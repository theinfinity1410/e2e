import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, realpath, symlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END_RECORD = 0x06064b50;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_RECORD_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_END_RECORD_SIZE = 56;
const MAX_COMMENT_SIZE = 0xffff;
const ZIP64_EXTRA_FIELD = 0x0001;
const SATURATED_16 = 0xffff;
const SATURATED_32 = 0xffffffff;
const ENCRYPTED = 0x1;
const STORED = 0;
const DEFLATED = 8;
const FILE_TYPE = 0o170000;
const SYMLINK_TYPE = 0o120000;
const PERMISSIONS = 0o777 & ~0o022;
const DEFAULT_PERMISSIONS = 0o644;
const MAX_LINK_SIZE = 4096;
const DAMAGED_DIRECTORY = 'the archive has a damaged central directory';

interface Entry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly mode: number;
  readonly headerOffset: number;
}

interface Directory {
  readonly entries: number;
  readonly size: number;
  readonly offset: number;
}

async function readAt(archive: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await archive.read(buffer, filled, length - filled, offset + filled);
    if (bytesRead === 0) throw new Error('the archive is truncated');
    filled += bytesRead;
  }
  return buffer;
}

function uint64(buffer: Buffer, offset: number): number {
  const value = Number(buffer.readBigUInt64LE(offset));
  if (!Number.isSafeInteger(value)) throw new Error('the archive has a size or an offset out of range');
  return value;
}

async function findDirectory(archive: FileHandle, archiveSize: number): Promise<Directory> {
  const tailSize = Math.min(archiveSize, END_RECORD_SIZE + MAX_COMMENT_SIZE);
  const tail = await readAt(archive, archiveSize - tailSize, tailSize);
  let at = tailSize - END_RECORD_SIZE;
  while (at >= 0 && !(tail.readUInt32LE(at) === END_RECORD && at + END_RECORD_SIZE + tail.readUInt16LE(at + 20) === tailSize)) at -= 1;
  if (at < 0) throw new Error('the archive has no end of central directory record');

  const entries = tail.readUInt16LE(at + 10);
  const size = tail.readUInt32LE(at + 12);
  const offset = tail.readUInt32LE(at + 16);
  if (entries !== SATURATED_16 && size !== SATURATED_32 && offset !== SATURATED_32) return { entries, size, offset };

  const locatorOffset = archiveSize - tailSize + at - ZIP64_LOCATOR_SIZE;
  const locator = locatorOffset < 0 ? undefined : await readAt(archive, locatorOffset, ZIP64_LOCATOR_SIZE);
  if (locator?.readUInt32LE(0) !== ZIP64_LOCATOR) return { entries, size, offset };
  const record = await readAt(archive, uint64(locator, 8), ZIP64_END_RECORD_SIZE);
  if (record.readUInt32LE(0) !== ZIP64_END_RECORD) throw new Error('the archive has a damaged ZIP64 end record');
  return { entries: uint64(record, 32), size: uint64(record, 40), offset: uint64(record, 48) };
}

function zip64Values(extra: Buffer): Buffer | undefined {
  for (let at = 0; at + 4 <= extra.length;) {
    const end = at + 4 + extra.readUInt16LE(at + 2);
    if (end > extra.length) throw new Error('the archive has a damaged extra field');
    if (extra.readUInt16LE(at) === ZIP64_EXTRA_FIELD) return extra.subarray(at + 4, end);
    at = end;
  }
  return undefined;
}

async function readEntries(archive: FileHandle, archiveSize: number): Promise<Entry[]> {
  const directory = await findDirectory(archive, archiveSize);
  if (directory.offset + directory.size > archiveSize) throw new Error('the archive is truncated');
  const records = await readAt(archive, directory.offset, directory.size);
  const entries: Entry[] = [];
  let at = 0;
  while (entries.length < directory.entries) {
    if (at + CENTRAL_HEADER_SIZE > records.length || records.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error(DAMAGED_DIRECTORY);
    const nameEnd = at + CENTRAL_HEADER_SIZE + records.readUInt16LE(at + 28);
    const extraEnd = nameEnd + records.readUInt16LE(at + 30);
    const next = extraEnd + records.readUInt16LE(at + 32);
    if (next > records.length) throw new Error(DAMAGED_DIRECTORY);
    const name = records.toString('utf8', at + CENTRAL_HEADER_SIZE, nameEnd);
    if ((records.readUInt16LE(at + 8) & ENCRYPTED) !== 0) throw new Error(`the archive entry "${name}" is encrypted`);

    const wide = zip64Values(records.subarray(nameEnd, extraEnd));
    let wideAt = 0;
    const widened = (value: number): number => {
      if (value !== SATURATED_32 || wide === undefined) return value;
      wideAt += 8;
      if (wideAt > wide.length) throw new Error('the archive has a damaged ZIP64 extra field');
      return uint64(wide, wideAt - 8);
    };
    const size = widened(records.readUInt32LE(at + 24));
    const compressedSize = widened(records.readUInt32LE(at + 20));
    const headerOffset = widened(records.readUInt32LE(at + 42));
    entries.push({
      name,
      method: records.readUInt16LE(at + 10),
      crc: records.readUInt32LE(at + 16),
      compressedSize,
      size,
      mode: records.readUInt32LE(at + 38) >>> 16,
      headerOffset,
    });
    at = next;
  }
  return entries;
}

function targetOf(root: string, name: string): string {
  const unsafe = name === '' || /^[/\\]|^[a-z]:|\0/i.test(name) || name.split(/[/\\]/).includes('..');
  if (unsafe) throw new Error(`the archive entry "${name}" points outside the archive`);
  return path.join(root, name);
}

async function* contents(archivePath: string, start: number, entry: Entry, signal: AbortSignal | undefined): AsyncGenerator<Buffer> {
  if (entry.method !== STORED && entry.method !== DEFLATED) throw new Error(`the archive entry "${entry.name}" uses the unsupported compression method ${String(entry.method)}`);
  let size = 0;
  let crc = 0;
  if (entry.compressedSize > 0) {
    const source = createReadStream(archivePath, { start, end: start + entry.compressedSize - 1, signal });
    const inflate = entry.method === DEFLATED ? createInflateRaw() : undefined;
    if (inflate !== undefined) source.once('error', (cause) => inflate.destroy(cause));
    try {
      for await (const chunk of (inflate === undefined ? source : source.pipe(inflate)) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > entry.size) break;
        crc = crc32(chunk, crc);
        yield chunk;
      }
    } finally {
      source.destroy();
      inflate?.destroy();
    }
  }
  if (size !== entry.size || crc !== entry.crc) throw new Error(`the archive entry "${entry.name}" is damaged`);
}

async function contentsStart(archive: FileHandle, archiveSize: number, entry: Entry): Promise<number> {
  const header = await readAt(archive, entry.headerOffset, LOCAL_HEADER_SIZE);
  if (header.readUInt32LE(0) !== LOCAL_HEADER) throw new Error(`the archive entry "${entry.name}" has a damaged header`);
  const start = entry.headerOffset + LOCAL_HEADER_SIZE + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + entry.compressedSize > archiveSize) throw new Error('the archive is truncated');
  return start;
}

async function text(body: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function createLinks(root: string, links: ReadonlyMap<string, string>): Promise<void> {
  for (const file of links.keys()) await mkdir(path.dirname(file), { recursive: true });
  for (const [file, link] of links) {
    if (path.isAbsolute(link) || path.win32.isAbsolute(link)) throw new Error(`the archive link "${path.relative(root, file)}" points outside the archive`);
    await symlink(link, file);
  }
  const realRoot = await realpath(root);
  for (const file of links.keys()) {
    const relative = path.relative(realRoot, await realpath(file));
    if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) throw new Error(`the archive link "${path.relative(root, file)}" points outside the archive`);
  }
}

export async function extractZip(archivePath: string, root: string, signal?: AbortSignal): Promise<void> {
  const archive = await open(archivePath, 'r');
  try {
    const { size: archiveSize } = await archive.stat();
    const links = new Map<string, string>();
    await mkdir(root, { recursive: true });
    for (const entry of await readEntries(archive, archiveSize)) {
      signal?.throwIfAborted();
      const target = targetOf(root, entry.name);
      if (entry.name.endsWith('/')) {
        await mkdir(target, { recursive: true });
        continue;
      }
      const body = contents(archivePath, await contentsStart(archive, archiveSize, entry), entry, signal);
      if ((entry.mode & FILE_TYPE) === SYMLINK_TYPE) {
        if (entry.size > MAX_LINK_SIZE) throw new Error(`the archive link "${entry.name}" is damaged`);
        if (links.has(target)) throw new Error(`the archive has two links named "${entry.name}"`);
        links.set(target, await text(body));
        continue;
      }
      await mkdir(path.dirname(target), { recursive: true });
      try {
        await pipeline(body, createWriteStream(target, { flags: 'wx' }), { signal });
      } catch (cause) {
        signal?.throwIfAborted();
        throw cause;
      }
      await chmod(target, entry.mode & PERMISSIONS || DEFAULT_PERMISSIONS);
    }
    await createLinks(root, links);
  } finally {
    await archive.close();
  }
}
