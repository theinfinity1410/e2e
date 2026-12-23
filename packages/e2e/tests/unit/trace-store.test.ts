import fs, { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import type { ActionTrace } from '@e2e-dev/core/lib/cache/trace';

const KEY = 'a'.repeat(64);
const FILE = `billing-upgrades-the-plan.${'a'.repeat(16)}.replay.yaml`;

const payload: ActionTrace = {
  actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }],
  executor: { name: 'example-agent' },
  recordedFor: { testId: 'tests/billing.e2e.ts::upgrades%20the%20plan', targetId: 'web', instructionDigest: 'd'.repeat(64) },
  summary: 'upgraded the plan',
  startPath: '/settings',
  verify: [{ testId: 'receipt', check: 'exact', expected: 'Paid' }],
};

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeStore(options: { maxBytes?: number; writable?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-trace-cache-'));
  tempDirs.push(directory);
  return {
    directory,
    store: new FileCacheStore({
      directory,
      maxBytes: options.maxBytes ?? MAX_CACHE_WIRE_BYTES,
      writable: options.writable ?? true,
    }),
  };
}

describe('FileCacheStore', () => {
  it('round-trips one entry as a flat YAML file named for its test and key', async () => {
    const { directory, store } = await makeStore();
    const checks = [...payload.verify, { role: 'heading', name: 'Pro', check: 'visible' } as const];
    const written = await store.write(KEY, { ...payload, verify: checks });
    expect(written?.bytes).toBeGreaterThan(0);
    expect(await readdir(directory)).toEqual([FILE]);
    const text = await readFile(path.join(directory, FILE), 'utf8');
    expect(text).toContain(`

verify:
  - testId: receipt
    check: exact
    expected: Paid

  - role: heading
    name: Pro
    check: visible

steps:
  - name: tap
`);
    expect(text).toContain(`\nmetadata:\n  key: ${KEY}\n`);
    expect(text).not.toMatch(/recordedFor|executor|instructionDigest|keyedBy/u);
    expect(text).not.toMatch(/[{}]/u);
    const read = await store.read(KEY);
    expect(read).toMatchObject({ status: 'hit', entry: { payload: {
      actions: payload.actions, verify: checks, summary: payload.summary, startPath: payload.startPath,
      recordedFor: { testId: 'tests/billing.e2e.ts::upgrades the plan', targetId: 'web' },
    } } });
    expect(read.status === 'hit' && read.edited).toBeUndefined();
  });

  it('misses on an absent entry and rejects a malformed key hash', async () => {
    const { store } = await makeStore();
    expect((await store.read(KEY)).status).toBe('miss');
    expect((await store.read('../escape')).status).toBe('invalid');
    expect(await store.write('../escape', payload)).toBeUndefined();
  });

  it('fails closed on unparseable, aliased, oversized, and misnamed recordings', async () => {
    const { directory, store } = await makeStore({ maxBytes: 4_096 });
    await store.write(KEY, payload);
    const recorded = await readFile(path.join(directory, FILE), 'utf8');
    const cases = [
      'steps: [torn',
      recorded.replace('summary: upgraded the plan', 'summary: &summary upgraded the plan\nagain: *summary'),
      recorded.replace('format: ', 'format: !custom '),
      `${recorded}pad: ${'x'.repeat(8_192)}\n`,
      recorded.replace(`key: ${KEY}`, `key: ${'a'.repeat(16)}${'b'.repeat(48)}`),
    ];
    for (const text of cases) {
      await writeFile(path.join(directory, FILE), text, 'utf8');
      expect((await store.read(KEY)).status).toBe('invalid');
    }
  });

  it('ignores a JSON entry an earlier release wrote, so the step records again', async () => {
    const { directory, store } = await makeStore();
    const legacy = path.join(directory, `${KEY}.json`);
    await writeFile(legacy, JSON.stringify({ schemaVersion: 'trace-1', createdAt: '2026-01-01T00:00:00.000Z', payload }), 'utf8');
    expect((await store.read(KEY)).status).toBe('miss');
    await store.write(KEY, payload);
    expect((await readdir(directory)).toSorted()).toEqual([FILE, `${KEY}.json`].toSorted());
  });

  it('replays a hand-edited recording but never overwrites or evicts it', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    const edited = (await readFile(file, 'utf8')).replace('expected: Paid', 'expected: Paid # was Pending');
    await writeFile(file, edited, 'utf8');

    const read = await store.read(KEY);
    expect(read.status === 'hit' && read.edited).toBe(true);
    expect(await store.write(KEY, { ...payload, summary: 'recorded again' })).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('kept');
    expect(await readFile(file, 'utf8')).toBe(edited);

    await writeFile(file, 'steps: [torn', 'utf8');
    expect(await store.write(KEY, payload)).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('kept');
    expect(await readFile(file, 'utf8')).toBe('steps: [torn');
  });

  it.each(['replace', 'evict', 'publish', 'save during eviction'])('keeps an editor save racing a cache %s', async (operation) => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    const edited = (await readFile(file, 'utf8')) + '# manual edit\n';
    const rename = fs.rename;
    const move = vi.spyOn(fs, 'rename').mockImplementationOnce(async (source, destination) => {
      const late = operation === 'publish' || operation === 'save during eviction';
      if (!late) await writeFile(file, edited);
      await rename(source, destination);
      if (late) await writeFile(file, edited);
    });
    syncBuiltinESMExports();
    try {
      const eviction = operation === 'evict' || operation === 'save during eviction';
      const [result] = await Promise.allSettled([eviction ? store.delete(KEY) : store.write(KEY, payload)]);
      const kept = expect.stringContaining('kept');
      expect(result).toMatchObject(eviction
        ? { status: 'rejected', reason: { message: kept } }
        : { status: 'fulfilled', value: undefined });
      expect(await readFile(file, 'utf8')).toBe(edited);
      expect(await store.recordings()).toHaveLength(1);
    } finally {
      move.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('notices a second recording and a writer lock added between reads', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    expect((await store.read(KEY)).status).toBe('hit');
    const file = path.join(directory, FILE);
    const other = path.join(directory, 'another-' + FILE);
    await fs.copyFile(file, other);
    expect((await store.read(KEY)).status).toBe('invalid');
    expect((await store.recordings()).map(({ read }) => read.status)).toEqual(['invalid', 'invalid']);
    await fs.unlink(other);
    const lock = path.join(directory, `.${KEY.slice(0, 16)}.lock`);
    await fs.link(file, lock);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', locked: true });
    expect(await store.write(KEY, payload)).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('writer lock');
    await fs.unlink(lock);
    await store.delete(KEY);
    expect(await store.read(KEY)).toEqual({ status: 'miss' });
  });

  it('keeps the displaced recording readable and blocks a second writer during replacement', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const move = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (source, destination) => {
      await move(source, destination);
      await fs.appendFile(destination, '# manual edit\n');
      const other = new FileCacheStore({ directory, writable: true, maxBytes: MAX_CACHE_WIRE_BYTES });
      expect(await other.read(KEY)).toMatchObject({ status: 'hit', edited: true });
      expect(await other.write(KEY, payload)).toBeUndefined();
    });
    syncBuiltinESMExports();
    try {
      expect(await store.write(KEY, payload)).toBeUndefined();
      expect(await store.read(KEY)).toMatchObject({ status: 'hit', edited: true });
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('retains an in-place save through a handle held across two replacements', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    await using editor = await fs.open(path.join(directory, FILE), 'a');
    expect(await store.write(KEY, { ...payload, summary: 'updated' })).toBeDefined();
    const previous = (await readdir(directory)).find((name) => name.endsWith('.previous'))!;
    expect(await store.write(KEY, { ...payload, summary: 'updated again' })).toBeDefined();
    await editor.appendFile('# manual change\n');
    expect(await readFile(path.join(directory, previous), 'utf8')).toContain('# manual change');
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', entry: { payload: { summary: 'updated again' } } });
  });

  it('rejects an edited target or route whose misspelling would remove a replay constraint', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, { ...payload, endPath: '/billing' });
    const file = path.join(directory, FILE);
    const yaml = await readFile(file, 'utf8');
    for (const changed of [yaml.replace('endPath:', 'endpath:'), yaml.replace('role: button', 'role: button\n      withIn: trial')]) {
      await writeFile(file, changed, 'utf8');
      expect(await store.read(KEY)).toMatchObject({ status: 'invalid' });
      expect(await store.write(KEY, payload)).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe(changed);
    }
  });

  it('does not count converted line endings as an edit', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('\n', '\r\n'), 'utf8');
    const read = await store.read(KEY);
    expect(read.status === 'hit' && read.edited).toBeUndefined();
    expect(await store.write(KEY, payload)).toBeDefined();
  });

  it('refuses to write an entry over its byte cap', async () => {
    const { store } = await makeStore({ maxBytes: 64 });
    expect(await store.write(KEY, payload)).toBeUndefined();
    expect((await store.read(KEY)).status).toBe('miss');
  });

  it('never writes when not writable', async () => {
    const { directory, store } = await makeStore({ writable: false });
    expect(await store.write(KEY, payload)).toBeUndefined();
    expect(await readdir(directory)).toEqual([]);
  });

  it('evicts an entry on delete, tolerating absence and read-only mode', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    await store.delete(KEY);
    expect(await store.read(KEY)).toEqual({ status: 'miss' });
    await store.delete(KEY);
    const readOnly = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
    await store.write(KEY, payload);
    await readOnly.delete(KEY);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit' });
  });
});
