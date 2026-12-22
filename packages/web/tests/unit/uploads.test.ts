import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UploadStaging } from '../../src/chromium/uploads.ts';

vi.mock('node:fs/promises', { spy: true });

let dir: string;
let shared: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e2e-uploads-'));
  shared = mkdtempSync(path.join(dir, 'shared-'));
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('waits for every running copy, one whose sibling failed included, before it empties the shared directory', async () => {
  const source = path.join(dir, 'slow.txt');
  writeFileSync(source, 'slow');
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let release!: () => void;
  let start!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const copying = new Promise<void>((resolve) => { start = resolve; });
  vi.mocked(mkdir).mockImplementationOnce(async (...args) => {
    start();
    await held;
    return actual.mkdir(...args);
  });

  const staging = new UploadStaging(shared);
  await expect(staging.stage([source, path.join(dir, 'missing.txt')])).rejects.toMatchObject({ code: 'ENOENT' });
  await copying;
  const disposing = staging.dispose();
  await expect(staging.stage([source])).rejects.toMatchObject({ code: 'INVALID_STATE' });
  expect(await readdir(shared)).toHaveLength(1);
  expect(rm).not.toHaveBeenCalled();

  release();
  await disposing;
  expect(copyFile).toHaveBeenCalledOnce();
  expect(await readdir(shared)).toEqual([]);
});
