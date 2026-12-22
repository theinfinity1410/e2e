import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractZip } from '../../src/zip.ts';
import { SYMLINK_MODE, zipOf, type ZipEntry } from '../helpers/zip.ts';

const chunkRead = vi.hoisted(() => ({ hook: undefined as (() => void) | undefined }));
vi.mock('node:zlib', async (importOriginal) => {
  const zlib = await importOriginal<typeof import('node:zlib')>();
  return {
    ...zlib,
    crc32: (...args: Parameters<typeof zlib.crc32>) => {
      chunkRead.hook?.();
      return zlib.crc32(...args);
    },
  };
});

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'e2e-zip-'));
});

afterEach(() => {
  chunkRead.hook = undefined;
  rmSync(directory, { recursive: true, force: true });
});

const extracted = (...parts: string[]): string => path.join(directory, 'out', ...parts);

async function extract(entries: readonly ZipEntry[], { zip64 = false, change = (archive: Buffer) => archive } = {}): Promise<void> {
  const archive = path.join(directory, 'archive.zip');
  writeFileSync(archive, change(zipOf(entries, { zip64 })));
  await extractZip(archive, extracted());
}

describe('extractZip', () => {
  it('extracts stored and deflated files, empty files, and directories', async () => {
    const long = 'chrome '.repeat(50_000);
    await extract([
      { name: 'app/' },
      { name: 'app/empty/' },
      { name: 'app/stored.txt', data: 'stored' },
      { name: 'app/deep/deflated.txt', data: long, deflate: true },
      { name: 'app/blank', data: '' },
    ]);

    expect(readFileSync(extracted('app', 'stored.txt'), 'utf8')).toBe('stored');
    expect(readFileSync(extracted('app', 'deep', 'deflated.txt'), 'utf8')).toBe(long);
    expect(readFileSync(extracted('app', 'blank'), 'utf8')).toBe('');
    expect(statSync(extracted('app', 'empty')).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the executable bits and drops setuid and the write access of others', async () => {
    await extract([
      { name: 'chrome', data: 'binary', mode: 0o104755 },
      { name: 'data.pak', data: 'data', mode: 0o100644 },
      { name: 'open.pak', data: 'data', mode: 0o100777 },
    ]);

    expect(statSync(extracted('chrome')).mode & 0o7777).toBe(0o755);
    expect(statSync(extracted('data.pak')).mode & 0o7777).toBe(0o644);
    expect(statSync(extracted('open.pak')).mode & 0o7777).toBe(0o755);
  });

  it.skipIf(process.platform === 'win32')('creates links inside the archive, through another link and before their target', async () => {
    await extract([
      { name: 'Framework/Current', data: 'Versions/Latest', mode: SYMLINK_MODE },
      { name: 'Framework/Versions/Latest', data: '159', mode: SYMLINK_MODE, deflate: true },
      { name: 'Framework/Versions/159/lib', data: 'library' },
    ]);

    expect(readlinkSync(extracted('Framework', 'Current'))).toBe('Versions/Latest');
    expect(readFileSync(extracted('Framework', 'Current', 'lib'), 'utf8')).toBe('library');
  });

  it.each(['../escaped', 'app/../../escaped', '/escaped', String.raw`..\escaped`, String.raw`C:\escaped`])('refuses an entry named %s', async (name) => {
    await expect(extract([{ name, data: 'x' }])).rejects.toThrow(`the archive entry "${name}" points outside the archive`);
    expect(existsSync(path.join(directory, 'escaped'))).toBe(false);
  });

  it('refuses two entries for one file', async () => {
    await expect(extract([{ name: 'chrome', data: 'first' }, { name: 'chrome', data: 'second' }])).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('refuses two links of one name', async () => {
    await expect(extract([
      { name: 'lib', data: 'lib', mode: 0o100644 },
      { name: 'Current', data: 'lib', mode: SYMLINK_MODE },
      { name: 'Current', data: 'other', mode: SYMLINK_MODE },
    ])).rejects.toThrow('the archive has two links named "Current"');
  });

  it.skipIf(process.platform === 'win32')('refuses a file written through a link', async () => {
    await expect(extract([{ name: 'dir', data: '..', mode: SYMLINK_MODE }, { name: 'dir/escaped', data: 'x' }])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(existsSync(path.join(directory, 'escaped'))).toBe(false);
  });

  it.each([true, false])('refuses contents that do not match their checksum (deflated: %s)', async (deflate) => {
    await expect(extract([{ name: 'chrome', data: 'binary', deflate, crc: 1 }])).rejects.toThrow('the archive entry "chrome" is damaged');
  });

  it('refuses an archive cut short', async () => {
    await expect(extract([{ name: 'chrome', data: 'binary' }], { change: (archive) => archive.subarray(0, -30) })).rejects.toThrow('the archive has no end of central directory record');
    await expect(extract([{ name: 'chrome', data: 'binary'.repeat(20) }], { change: (archive) => archive.subarray(60) })).rejects.toThrow('the archive is truncated');
  });

  it('reads the sizes and offsets of a ZIP64 archive', async () => {
    await extract([{ name: 'stored', data: 'first' }, { name: 'deflated', data: 'second', deflate: true }], { zip64: true });
    expect(readFileSync(extracted('stored'), 'utf8')).toBe('first');
    expect(readFileSync(extracted('deflated'), 'utf8')).toBe('second');
  });

  it('refuses a central directory whose records run past its end or past their extra field', async () => {
    const endRecord = 22;
    const shorterDirectory = (archive: Buffer) => {
      const at = archive.length - endRecord + 12;
      archive.writeUInt32LE(archive.readUInt32LE(at) - 3, at);
      return archive;
    };
    await expect(extract([{ name: 'chrome', data: 'binary' }], { change: shorterDirectory })).rejects.toThrow('the archive has a damaged central directory');

    const extraLength = (length: number) => (archive: Buffer) => {
      archive.writeUInt16LE(length, archive.length - endRecord - 76 - 28 + 2);
      return archive;
    };
    await expect(extract([{ name: 'chrome', data: 'binary' }], { zip64: true, change: extraLength(200) })).rejects.toThrow('the archive has a damaged extra field');
    await expect(extract([{ name: 'chrome', data: 'binary' }], { zip64: true, change: extraLength(16) })).rejects.toThrow('the archive has a damaged ZIP64 extra field');
  });

  it.each([false, true])('stops at a cancellation in the middle of a file, whatever the read or write under way (deflated: %s)', async (deflate) => {
    const data = randomBytes(1024 * 1024).toString('hex');
    const archive = path.join(directory, 'archive.zip');
    writeFileSync(archive, zipOf([{ name: 'chrome', data, deflate }, { name: 'next', data: 'next' }]));

    for (let turns = 0; turns < 10; turns += 1) {
      const cancel = new AbortController();
      const root = extracted(String(turns));
      const abortAfter = (left: number): void => {
        if (left === 0) cancel.abort();
        else setImmediate(abortAfter, left - 1);
      };
      chunkRead.hook = () => {
        chunkRead.hook = undefined;
        abortAfter(turns);
      };

      await expect(extractZip(archive, root, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(statSync(path.join(root, 'chrome')).size).toBeLessThan(data.length);
      expect(existsSync(path.join(root, 'next'))).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32').each(['/etc/hosts', '../../outside', '../..'])('refuses a link to %s', async (link) => {
    writeFileSync(path.join(directory, 'outside'), 'secret');
    await expect(extract([{ name: 'dir/link', data: link, mode: SYMLINK_MODE }])).rejects.toThrow(/the archive link "dir\/link" points outside the archive/);
  });

  it.skipIf(process.platform === 'win32')('refuses a link to nothing', async () => {
    await expect(extract([{ name: 'link', data: 'missing', mode: SYMLINK_MODE }])).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
