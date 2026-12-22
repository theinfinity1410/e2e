import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  readonly name: string;
  readonly data?: string;
  readonly mode?: number;
  readonly deflate?: boolean;
  readonly crc?: number;
}

export const SYMLINK_MODE = 0o120777;

function zip64Extra(...values: readonly number[]): Buffer {
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(values.length * 8, 2);
  for (const [index, value] of values.entries()) extra.writeBigUInt64LE(BigInt(value), 4 + index * 8);
  return extra;
}

function zip64End(entries: number, size: number, offset: number): Buffer {
  const end = Buffer.alloc(76);
  end.writeUInt32LE(0x06064b50, 0);
  end.writeBigUInt64LE(44n, 4);
  end.writeBigUInt64LE(BigInt(entries), 24);
  end.writeBigUInt64LE(BigInt(entries), 32);
  end.writeBigUInt64LE(BigInt(size), 40);
  end.writeBigUInt64LE(BigInt(offset), 48);
  end.writeUInt32LE(0x07064b50, 56);
  end.writeBigUInt64LE(BigInt(offset + size), 64);
  end.writeUInt32LE(1, 72);
  return end;
}

export function browserArchive(root: string, content = 'binary'): Buffer {
  const files = [
    process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell',
    'chrome',
    'chrome.exe',
    'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ];
  return zipOf(files.map((file) => ({ name: `${root}/${file}`, data: content, mode: 0o100755, deflate: true })));
}

export function zipOf(entries: readonly ZipEntry[], { zip64 = false } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data = '', mode = 0o100644, deflate = false, crc = crc32(data) } of entries) {
    const stored = Buffer.from(data);
    const body = deflate ? deflateRawSync(stored) : stored;
    const nameBytes = Buffer.from(name);
    const sizes = Buffer.alloc(16);
    sizes.writeUInt32LE(crc, 0);
    sizes.writeUInt32LE(zip64 ? 0xffffffff : body.length, 4);
    sizes.writeUInt32LE(zip64 ? 0xffffffff : stored.length, 8);
    sizes.writeUInt16LE(nameBytes.length, 12);
    const extra = zip64 ? zip64Extra(stored.length, body.length, offset) : Buffer.alloc(0);
    sizes.writeUInt16LE(extra.length, 14);
    const local = Buffer.alloc(14);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    const central = Buffer.alloc(16);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((mode << 16) >>> 0, 6);
    tail.writeUInt32LE(zip64 ? 0xffffffff : offset, 10);
    locals.push(local, sizes, nameBytes, extra, body);
    centrals.push(central, sizes, tail, nameBytes, extra);
    offset += local.length + sizes.length + nameBytes.length + extra.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, directory, ...(zip64 ? [zip64End(entries.length, directory.length, offset)] : []), end]);
}
