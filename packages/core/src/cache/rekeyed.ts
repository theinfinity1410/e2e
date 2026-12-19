import type { ResolvedCacheConfig } from '../config/resolve.ts';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from './store.ts';
import { callDigest } from './identity.ts';
import type { ActionTrace, TraceProvenance } from './trace.ts';

export class StoredRecordings {
  private readonly store: FileCacheStore;
  /** Key hashes by the call digest of the step each entry was recorded for. */
  private listing: Promise<ReadonlyMap<string, readonly string[]>> | undefined;

  constructor(store: FileCacheStore) {
    this.store = store;
  }

  /**
   * The key hash of an entry recorded for `step` under a key other than
   * `keyHash`, with the key context it recorded, undefined when there is
   * none, or `unlisted` when the store cannot be listed. `step` is in the form an entry stores it (`recordedProvenance`).
   * Only an entry that records the whole step counts: one written before the
   * params, occurrence, and agent were recorded could belong to another call
   * of the same instruction, and a read-write run that replays it completes
   * it (`settleStagedTraces`). A truncated entry never replays under any key,
   * so it is never the reason a step is stale.
   */
  async underAnotherKey(keyHash: string, step: TraceProvenance): Promise<{ readonly keyHash: string; readonly keyedBy?: ActionTrace['keyedBy'] } | 'unlisted' | undefined> {
    const key = callDigest(step);
    if (key === undefined) return undefined;
    let listing: ReadonlyMap<string, readonly string[]>;
    try {
      this.listing ??= this.list().catch((cause: unknown) => {
        this.listing = undefined;
        throw cause;
      });
      listing = await this.listing;
    } catch {
      return 'unlisted';
    }
    for (const candidate of listing.get(key) ?? []) {
      if (candidate === keyHash) continue;
      const read = await this.store.read(candidate).catch(() => undefined);
      if (read?.status === 'hit') {
        const keyedBy = read.entry.payload.keyedBy;
        return { keyHash: candidate, ...(keyedBy === undefined ? {} : { keyedBy }) };
      }
    }
    return undefined;
  }

  private async list(): Promise<ReadonlyMap<string, readonly string[]>> {
    const steps = new Map<string, string[]>();
    for (const { keyHash, read } of await this.store.recordings()) {
      if (!keyHash || read.status !== 'hit' || read.entry.payload.truncated === true || read.entry.payload.assertionDigest) continue;
      const key = callDigest(read.entry.payload.recordedFor);
      if (key !== undefined) steps.set(key, [...(steps.get(key) ?? []), keyHash]);
    }
    return steps;
  }
}

export function storedRecordingsFor(cache: ResolvedCacheConfig): StoredRecordings | undefined {
  if (cache.strict === false || cache.mode === 'off' || cache.store !== undefined) return undefined;
  return new StoredRecordings(new FileCacheStore({ directory: cache.dir, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false }));
}
