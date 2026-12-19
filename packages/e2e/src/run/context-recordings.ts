/** One replay cache per context. All use the same report's step indexes for verification. */

import type { AttemptStatus } from './records.ts';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';

type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

export class ContextRecordings {
  private readonly held: AgentCacheContext[] = [];

  constructor(private readonly identity: AttemptCacheIdentity) {}

  cache(key?: string, destination?: ResolvedTarget, overrides?: object): AgentCacheContext | undefined {
    const parent = this.identity.target;
    const resolved = destination ? replayIdentity(destination, overrides) : parent;
    const target = resolved.targetId === parent.targetId ? resolved : {
      ...resolved,
      appIdentity: canonicalDigest({
        parent: { targetId: parent.targetId, appIdentity: parent.appIdentity },
        destination: resolved.appIdentity,
      }),
    };
    const cache = createAgentCacheContext({ ...this.identity, target, actor: key });
    if (cache !== undefined) this.held.push(cache);
    return cache;
  }

  /** An interruption leaves the cache alone. Checks during teardown cannot confirm a failed flow. */
  async settle(attempt: {
    status: AttemptStatus;
    failed: boolean;
    lastVerifiedStepIndex: number;
    lastVerifiedAtFailure: number;
    implicatesUnconfirmed: boolean;
  }): Promise<ReadonlyMap<number, CacheWrite>> {
    const settlement: AttemptSettlement | undefined = attempt.status === 'interrupted' ? undefined : {
      passed: attempt.status === 'passed' && !attempt.failed,
      lastVerifiedStepIndex: attempt.failed ? attempt.lastVerifiedAtFailure : attempt.lastVerifiedStepIndex,
      implicatesUnconfirmed: !attempt.failed || attempt.implicatesUnconfirmed,
    };
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    return writes;
  }
}
