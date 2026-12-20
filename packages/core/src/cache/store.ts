/**
 * Trace entry storage.
 *
 * One YAML recording per key under `.e2e/cache/`, named for the test it was
 * recorded in and the head of the key digest
 * (`checkout-pays-by-card.3f2a9c1d0b7e4a51.replay.yaml`); the full digest is
 * inside the file and must match. Reads fail closed: an oversized,
 * unparseable, or mismatched file is a miss, never a repair. Writes go
 * through a temporary file and an exclusive link, so a crashed or concurrent
 * writer cannot leave a torn entry behind.
 *
 * A recording a person edited (`recording-yaml.ts`) belongs to them: it
 * replays like any other, but a run never overwrites or evicts it, and
 * neither does it replace a file it cannot read. Only an explicit
 * `e2e cache clear` removes those.
 *
 * The interface exists so a remote store — the cloud's shared cache — can
 * replace the filesystem without the harness noticing.
 */

import { randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../internal/errors.ts';
import { parseRecording, RECORDING_NAME_HASH_CHARS, RECORDING_SUFFIX, recordingSlug, serializeRecording } from './recording-yaml.ts';
import { buildTraceEntry, TRACE_SCHEMA_VERSION, type ActionTrace, type TraceEntry } from './trace.ts';
import { readTraceEntry } from './trace-read.ts';

export const MAX_CACHE_WIRE_BYTES = 1_048_576;

const KEY_HASH = /^[a-f0-9]{64}$/u;

/** A recording's file name: slug, digest head, suffix. Nothing in it can name another directory. */
const RECORDING_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.([a-f0-9]{16})\.replay\.yaml$/u;

/** Files earlier releases wrote, which no longer replay: a JSON entry per key digest and its writer's leftovers. */
const LEGACY_FILE = /^[a-f0-9]{64}\.json(?:\.[a-f0-9]{16}\.tmp)?$/u;

const PREVIOUS_SUFFIX = '.previous';
const REPLACING_SUFFIX = '.replacing';

/** A crashed writer's unpublished recording. Conflicting .bak files are never cleared. */
const TEMPORARY_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.yaml\.[a-f0-9]{16}\.tmp$/u;

export type CacheReadResult =
  | {
      readonly status: 'hit';
      readonly entry: TraceEntry;
      readonly bytes: number;
      /** Set when a person changed the recording after it was written; a file store never overwrites or evicts it. */
      readonly edited?: boolean;
    }
  | { readonly status: 'miss' }
  | { readonly status: 'invalid'; readonly reason: string; readonly bytes?: number; readonly edited?: boolean };

/** Where the replay cache keeps its entries: the file store by default, or a host's own through `cache.store`. */
export interface CacheStore {
  readonly writable: boolean;
  read(keyHash: string): Promise<CacheReadResult>;
  /** Persists one trace, returning its size, or undefined when not written. */
  write(keyHash: string, payload: ActionTrace): Promise<{ bytes: number } | undefined>;
  /**
   * Evicts one entry, best-effort. Called when a replayed or just-recorded
   * flow is implicated in a failed attempt: the entry re-records on the next
   * pass instead of replaying a poisoned flow forever. Optional — a store
   * without eviction merely stays stale until the next confirmed write.
   * Resolves when the entry is absent; rejects when deletion fails so the
   * best-effort caller can avoid reporting a successful eviction.
   */
  delete?(keyHash: string): Promise<void>;
}

type RecordingRead = CacheReadResult & { readonly locked?: true };

/** A writer can exit with the lock still held. The lock itself can contain a recording. */
export function lockNotice(keyHash: string): string {
  return `Found a writer lock .${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}.lock. After all writers exit, recover any edits and remove the leftover lock to resume writes.`;
}

/** Validate custom store results just like local files. An unavailable store leaves the step live. */
export async function readRecording(store: CacheStore, keyHash: string): Promise<RecordingRead | undefined> {
  try {
    const read = await store.read(keyHash);
    if (read.status !== 'hit') return read;
    const entry = readTraceEntry(read.entry);
    if (entry) return { ...read, entry };
    return { status: 'invalid', reason: 'the store returned a malformed recording', ...(read.edited && { edited: true }) };
  } catch {
    return undefined;
  }
}

export interface FileCacheStoreOptions {
  readonly directory: string;
  readonly maxBytes: number;
  readonly writable: boolean;
}

/** One recording file in the store directory and what reading it gave. */
export interface StoredRecording {
  readonly name: string;
  /** The key digest the file records, when it could be read. */
  readonly keyHash?: string;
  readonly read: Exclude<CacheReadResult, { readonly status: 'miss' }>;
}

/**
 * What a file in a store directory is to the store: a recording, a file an
 * earlier release wrote that must be recorded again, a crashed writer's
 * leftover, or none of these (undefined), which the store never touches.
 */
export function storeFileKind(name: string): 'recording' | 'legacy' | 'temporary' | undefined {
  if (RECORDING_FILE.test(name)) return 'recording';
  if (LEGACY_FILE.test(name)) return 'legacy';
  if (TEMPORARY_FILE.test(name)) return 'temporary';
  if (name.startsWith('.') && name.endsWith(REPLACING_SUFFIX) && RECORDING_FILE.test(name.slice(1, -REPLACING_SUFFIX.length))) return 'temporary';
  if (name.startsWith('.') && name.endsWith(PREVIOUS_SUFFIX)) {
    const original = name.slice(1, -PREVIOUS_SUFFIX.length).replace(/\.[a-f0-9]{16}$/u, '');
    if (RECORDING_FILE.test(original)) return 'temporary';
  }
  return undefined;
}

/** Publish a complete file only if nobody has saved a new version at its destination. */
async function publish(source: string, destination: string): Promise<boolean> {
  try {
    await link(source, destination);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw cause;
  }
}

export class FileCacheStore implements CacheStore {
  readonly writable: boolean;

  private readonly directory: string;
  private readonly maxBytes: number;
  private index?: { stamp: string; files: Map<string, string[]>; locks: Set<string> };

  constructor(options: FileCacheStoreOptions) {
    this.directory = options.directory;
    this.maxBytes = Math.min(options.maxBytes, MAX_CACHE_WIRE_BYTES);
    this.writable = options.writable;
  }

  async read(keyHash: string): Promise<RecordingRead> {
    if (!KEY_HASH.test(keyHash)) return { status: 'invalid', reason: 'key hash is not a SHA-256 digest' };
    const { files, locks } = await this.readIndex();
    const head = keyHash.slice(0, RECORDING_NAME_HASH_CHARS);
    const names = files.get(head) ?? [];
    const lock = this.writable && locks.has(`.${head}.lock`) ? { locked: true as const } : {};
    if (names.length > 1) return { status: 'invalid', reason: `${names.length} recordings share this key: ${names.join(', ')}` };
    const file = names[0] === undefined ? undefined : await this.readRecording(names[0]);
    if (file === undefined) return { status: 'miss', ...lock };
    if (file.read.status === 'hit' && file.keyHash !== keyHash) {
      return { status: 'invalid', reason: `${names[0]} records another key`, bytes: file.read.bytes };
    }
    return { ...file.read, ...lock };
  }

  async write(keyHash: string, payload: ActionTrace, prompt?: string): Promise<{ bytes: number } | undefined> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return undefined;

    const existing = await this.namesFor(keyHash);
    if (existing.length > 1) return undefined;
    // An existing file keeps its name, even one a person renamed.
    const name = existing[0] ?? `${recordingSlug(payload.recordedFor)}.${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}${RECORDING_SUFFIX}`;

    const serialized = serializeRecording(keyHash, buildTraceEntry(payload), prompt);
    if (serialized === undefined) return undefined;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > this.maxBytes) return undefined;

    await mkdir(this.directory, { recursive: true });
    const file = join(this.directory, name);
    const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(pending, serialized, { mode: 0o600, flag: 'wx' });
      const published = await this.commit(name, keyHash, pending, existing.length === 0);
      return published ? { bytes } : undefined;
    } finally {
      await unlink(pending).catch(() => undefined);
    }
  }

  /** Rejects rather than delete a recording a person edited or that cannot be read. */
  async delete(keyHash: string): Promise<void> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return;
    const names = await this.namesFor(keyHash);
    if (names.length > 1) throw new Error(`${names.length} recordings share key ${keyHash}; none was evicted`);
    if (names[0] === undefined) return;
    if (!(await this.commit(names[0], keyHash)) || (await this.namesFor(keyHash)).length > 0) {
      throw new Error(`${names[0]} was edited or cannot be read, so it is kept`);
    }
  }

  /** Claim the key before moving any file. The claim also tests hard-link support on this volume. */
  private async commit(name: string, keyHash: string, pending?: string, create = false): Promise<boolean> {
    const file = join(this.directory, name);
    const lock = join(this.directory, `.${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}.lock`);
    if (!(await publish(pending ?? file, lock))) {
      if (!pending) throw new Error(lockNotice(keyHash));
      return false;
    }
    try {
      const names = await this.names();
      if (names.includes(`.${name}${REPLACING_SUFFIX}`)) return false;
      if (create && pending) return await publish(pending, file);
      return await this.replace(name, keyHash, pending);
    } finally {
      await unlink(lock);
    }
  }

  /** Check the file actually moved aside, since an editor can save after the initial read. */
  private async replace(name: string, keyHash: string, pending?: string): Promise<boolean> {
    if (!(await this.replaceable(name, keyHash))) return false;
    const file = join(this.directory, name);
    // An editor can save to this inode even after several later replacements.
    const version = `${name}.${randomBytes(8).toString('hex')}`;
    const recovery = join(this.directory, `.${version}${PREVIOUS_SUFFIX}`);
    const conflict = `${version}.bak`;
    const backup = pending ? `.${name}${REPLACING_SUFFIX}` : conflict;
    const claimed = join(this.directory, backup);
    try {
      await rename(file, claimed);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return pending === undefined;
      throw cause;
    }

    let restore = true;
    try {
      if (!(await this.replaceable(backup, keyHash))) return false;
      const published = pending === undefined || await publish(pending, file);
      restore = false;
      return published;
    } finally {
      // If both names were saved concurrently, leave the displaced version in its own backup.
      if (await publish(claimed, restore ? file : recovery)) await unlink(claimed);
      else if (pending) await rename(claimed, join(this.directory, conflict));
    }
  }

  /** Reuse only the names across reads. Always open the YAML again and rescan before writes and evictions. */
  private async readIndex() {
    let stamp: string | undefined;
    try {
      const dir = await stat(this.directory, { bigint: true });
      // Multiple changes can share the same filesystem clock tick, even with nanosecond fields.
      if (Date.now() - Number(dir.ctimeMs) > 1_000) stamp = `${dir.dev}:${dir.ino}:${dir.mtimeNs}:${dir.ctimeNs}`;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      return { files: new Map<string, string[]>(), locks: new Set<string>() };
    }
    if (stamp && this.index?.stamp === stamp) return this.index;
    const files = new Map<string, string[]>();
    const locks = new Set<string>();
    for (const name of await this.activeNames()) {
      if (name.endsWith('.lock')) locks.add(name);
      const head = RECORDING_FILE.exec(name)?.[1];
      if (!head) continue;
      const matches = files.get(head);
      if (matches) matches.push(name);
      else files.set(head, [name]);
    }
    if (stamp) this.index = { stamp, files, locks };
    return { files, locks };
  }

  /** An interrupted replacement still has an active recording. An eviction never does. */
  private async activeNames(): Promise<string[]> {
    const names = await this.names();
    return [...new Set(names.map((name) => name.startsWith('.') && name.endsWith(REPLACING_SUFFIX)
      ? name.slice(1, -REPLACING_SUFFIX.length) : name))];
  }

  /** Every recording-named file in the directory, read, in name order; none when the directory does not exist. */
  async recordings(): Promise<StoredRecording[]> {
    const recordings: StoredRecording[] = [];
    for (const name of (await this.activeNames()).toSorted()) {
      if (!RECORDING_FILE.test(name)) continue;
      const recording = await this.readRecording(name);
      if (recording !== undefined) recordings.push(recording);
    }
    return recordings;
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.directory);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw cause;
    }
  }

  /**
   * The recording files whose name carries this key's digest head. Names
   * come from the directory listing and must match `RECORDING_FILE`, so no
   * caller-supplied text ever becomes a path component.
   */
  private async namesFor(keyHash: string): Promise<string[]> {
    const head = keyHash.slice(0, RECORDING_NAME_HASH_CHARS);
    return (await this.activeNames()).filter((name) => RECORDING_FILE.exec(name)?.[1] === head).toSorted();
  }

  /** Reads one recording file; undefined when it vanished since the listing. */
  private async readRecording(name: string): Promise<StoredRecording | undefined> {
    // The writer may have finished between the two reads.
    const loaded = await this.load(name) ?? await this.load(`.${name}${REPLACING_SUFFIX}`) ?? await this.load(name);
    if (loaded === undefined) return undefined;
    if ('reason' in loaded) return { name, read: { status: 'invalid', ...loaded } };
    const { text, bytes } = loaded;
    const parsed = parseRecording(text);
    if (parsed === undefined) return { name, read: { status: 'invalid', reason: `${name} is not a single plain YAML mapping`, bytes, edited: true } };
    // A key whose head is not the one in the name would be unreachable by `read`, so it does not count.
    const head = RECORDING_FILE.exec(name)?.[1];
    const keyHash = typeof parsed.keyHash === 'string' && KEY_HASH.test(parsed.keyHash) && parsed.keyHash.startsWith(head ?? '-') ? parsed.keyHash : undefined;
    const entry = readTraceEntry(parsed.entry);
    // A typo in an edited selector or path must never drop a constraint.
    if (keyHash === undefined || entry === undefined || !isDeepStrictEqual(parsed.entry, entry)) {
      return {
        name,
        ...(keyHash === undefined ? {} : { keyHash }),
        read: { status: 'invalid', reason: `${name} is not a replayable ${TRACE_SCHEMA_VERSION} entry`, bytes, ...(parsed.edited ? { edited: true } : {}) },
      };
    }
    return { name, keyHash, read: { status: 'hit', entry, bytes, ...(parsed.edited ? { edited: true } : {}) } };
  }

  /**
   * Whether an automatic write or eviction may replace this file: only one
   * e2e wrote, left unchanged, for this very key. A file from an older
   * schema qualifies; an edited, unparseable, or oversized one does not.
   */
  private async replaceable(name: string, keyHash: string): Promise<boolean> {
    const loaded = await this.load(name);
    if (!loaded || 'reason' in loaded) return false;
    const parsed = parseRecording(loaded.text);
    return parsed !== undefined && !parsed.edited && parsed.keyHash === keyHash;
  }

  /**
   * The file's text, a reason it cannot be read, or undefined when it is
   * gone. The size is checked before the read, so an oversized file is never
   * pulled into memory.
   */
  private async load(name: string): Promise<{ text: string; bytes: number } | { reason: string; bytes?: number } | undefined> {
    const path = join(this.directory, name);
    let bytes: number;
    try {
      bytes = (await stat(path)).size;
    } catch {
      return undefined;
    }
    if (bytes > this.maxBytes) return { reason: `recording is ${bytes} bytes, over the ${this.maxBytes}-byte limit`, bytes };
    try {
      return { text: await readFile(path, 'utf8'), bytes };
    } catch (cause) {
      return { reason: `recording is unreadable: ${errorMessage(cause)}`, bytes };
    }
  }
}
