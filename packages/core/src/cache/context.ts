import type { CacheStrictSource, ResolvedCacheConfig } from '../config/resolve.ts';
import { canonicalJson } from '../internal/ids.ts';
import { displayPath, insideProjectRoot } from '../internal/paths.ts';
import { REPLAY_POLICY_VERSION } from './relocate.ts';
import {
  buildTraceCacheKey,
  callDigest,
  createCallIndexer,
  keyContext,
  projectIdentity,
  traceCacheKeyHash,
  traceCallSignature,
  type CacheAgentIdentity,
  type CacheTargetIdentity,
  type TraceCacheKind,
  type TraceCallSignature,
} from './identity.ts';
import type { StoredRecordings } from './rekeyed.ts';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES, type CacheStore } from './store.ts';
import type { ActionTrace, TraceKeyContext, TraceProvenance } from './trace.ts';
import type { JsonValue } from '../types.ts';

export interface TraceStep {
  readonly index: number;
  firstCheck: number;
  completionOrder: number;
}

export type StagedTrace = {
  readonly keyHash: string;
  readonly step: Readonly<TraceStep>;
  readonly prompt?: () => string;
} & (
  | { readonly kind: 'write'; readonly trace: ActionTrace }
  | { readonly kind: 'keep'; readonly recordedFor: TraceProvenance }
  | { readonly kind: 'decided'; readonly outcome: 'evicted' | 'no-change' | 'kept' }
);

export interface ClaimedKey {
  readonly keyHash: string;
  readonly context: TraceKeyContext;
  readonly step: TraceProvenance;
}

export interface AgentCacheContext {
  readonly mode: 'read-only' | 'read-write';
  readonly store: CacheStore;
  readonly replayEligible: boolean;
  readonly strict: false | { readonly advice: string; readonly recordAdvice: string; readonly recordings?: StoredRecordings };
  claimKey(
    kind: TraceCacheKind,
    instruction: string,
    params: Readonly<Record<string, JsonValue>> | undefined,
    agent: CacheAgentIdentity,
  ): ClaimedKey;
  readonly staged: StagedTrace[];
}

/**
 * What became of a step's recording. `saved`: written for the next run.
 * `kept`: the entry it replayed, or one holding the same flow, stays as it
 * is. `unconfirmed`: withheld because the attempt failed before confirmation.
 * `evicted`: the entry was deleted, since it replayed into a failure or a
 * repair. `no-change`: the step passed but changed nothing a replay could
 * check, so there was nothing to record. `not-written`: confirmed, but the
 * store did not write it (the file store, for one, refuses a recording past
 * its size limit).
 */
export type CacheWrite = 'saved' | 'kept' | 'unconfirmed' | 'evicted' | 'no-change' | 'not-written';

async function holdsSameFlow(store: CacheStore, keyHash: string, trace: ActionTrace): Promise<boolean> {
  const existing = await store.read(keyHash);
  return existing.status === 'hit' && flowOf(existing.entry.payload) === flowOf(trace);
}

function flowOf(trace: ActionTrace): string {
  const { summary: _summary, keyedBy: _keyedBy, recordedBy: _recordedBy, recordedFor, executor: _executor, actions, ...flow } = trace;
  return canonicalJson({
    ...flow,
    call: trace.assertionDigest ? null : callDigest(recordedFor) ?? null,
    actions: actions.map((action) => {
      if (action.name !== 'tool') return action;
      const { derived: _derived, ...gap } = action;
      return gap;
    }),
  });
}

function writeRecording(store: CacheStore, entry: StagedTrace, trace: ActionTrace) {
  return store instanceof FileCacheStore
    ? store.write(entry.keyHash, trace, entry.prompt?.())
    : store.write(entry.keyHash, trace);
}

async function completeProvenance(store: CacheStore, entry: Extract<StagedTrace, { kind: 'keep' }>): Promise<void> {
  const { keyHash, recordedFor } = entry;
  const existing = await store.read(keyHash);
  if (existing.status !== 'hit') return;
  const stored = existing.entry.payload.recordedFor;
  const complete = stored && 'callDigest' in stored
    ? stored.callDigest === callDigest(recordedFor)
    : stored?.callIndex !== undefined && stored.identityDigest === recordedFor.identityDigest;
  if (!complete) await writeRecording(store, entry, { ...existing.entry.payload, recordedFor });
}

export interface AttemptSettlement {
  readonly passed?: boolean;
  readonly lastVerifiedStepIndex: number;
  readonly implicatesUnconfirmed: boolean;
  readonly survived?: readonly SurvivedFailure[];
}

export interface SurvivedFailure {
  readonly lastVerifiedStepIndex: number;
  readonly completedAgents: number;
  readonly failedStepIndex: number;
  readonly implicates: boolean;
}

function recordingFailure(step: Readonly<TraceStep>, failures: readonly SurvivedFailure[]): SurvivedFailure | undefined {
  let outage: SurvivedFailure | undefined;
  for (const failure of failures) {
    const unchecked = step.completionOrder <= failure.completedAgents && step.firstCheck > failure.lastVerifiedStepIndex;
    if (step.index !== failure.failedStepIndex && !unchecked) continue;
    if (failure.implicates) return failure;
    outage = failure;
  }
  return outage;
}

export async function settleStagedTraces(
  context: AgentCacheContext,
  settlement: AttemptSettlement | undefined,
): Promise<ReadonlyMap<number, CacheWrite>> {
  const outcomes = new Map<number, CacheWrite>();
  const staged = context.staged.splice(0);
  for (const entry of staged) {
    const { index: at, firstCheck } = entry.step;
    const tell = (write: CacheWrite): void => {
      outcomes.set(at, write);
    };
    if (entry.kind === 'decided') {
      tell(entry.outcome);
      continue;
    }
    if (settlement === undefined || context.mode !== 'read-write') continue;
    const failure = settlement.survived && recordingFailure(entry.step, settlement.survived);
    const confirmed = failure === undefined && Number.isFinite(firstCheck) && (settlement.passed === true || firstCheck <= settlement.lastVerifiedStepIndex);
    try {
      if (!confirmed) {
        const deletes = (failure?.implicates ?? settlement.implicatesUnconfirmed) && context.store.delete !== undefined;
        const deleted = deletes && await context.store.delete!(entry.keyHash).then(() => true, () => false);
        tell(entry.kind === 'keep' && deleted ? 'evicted' : 'unconfirmed');
        continue;
      }
      if (entry.kind === 'keep') {
        tell('kept');
        await completeProvenance(context.store, entry);
        continue;
      }
      if (await holdsSameFlow(context.store, entry.keyHash, entry.trace)) {
        tell('kept');
        continue;
      }
      const written = await writeRecording(context.store, entry, entry.trace);
      tell(written === undefined ? 'not-written' : 'saved');
    } catch {
      if (entry.kind === 'write' && confirmed) tell('not-written');
    }
  }
  return outcomes;
}

export function createAgentCacheContext(options: {
  readonly cache: ResolvedCacheConfig;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly testId: string;
  readonly target: CacheTargetIdentity;
  readonly replay?: boolean;
  readonly recordings?: StoredRecordings | undefined;
  readonly actor?: string | undefined;
}): AgentCacheContext | undefined {
  if (options.cache.mode === 'off') return undefined;
  const strict = options.cache.strict !== false;
  const mode = strict ? 'read-only' : options.cache.mode;
  const store =
    options.cache.store ??
    new FileCacheStore({
      directory: options.cache.dir,
      maxBytes: MAX_CACHE_WIRE_BYTES,
      writable: mode === 'read-write',
    });
  const project = projectIdentity(options.projectId);
  let previousKey: string | undefined;
  const indexers = new Map<string, ReturnType<typeof createCallIndexer>>();
  const nextCallIndex = (agent: CacheAgentIdentity, signature: TraceCallSignature): number => {
    const agentKey = canonicalJson([agent.name, agent.context ?? '']);
    const indexer = indexers.get(agentKey) ?? createCallIndexer();
    indexers.set(agentKey, indexer);
    return indexer(signature);
  };
  return {
    mode,
    store,
    replayEligible: strict || options.replay !== false,
    strict:
      options.cache.strict === false
        ? false
        : {
            advice: recordingAdvice(options.cache, options.cache.strict, options.projectRoot, 'stale'),
            recordAdvice: recordingAdvice(options.cache, options.cache.strict, options.projectRoot, 'missing'),
            ...(options.recordings === undefined ? {} : { recordings: options.recordings }),
          },
    claimKey: (kind, instruction, params, agent) => {
      const signature = traceCallSignature(kind, instruction, params);
      const callIndex = nextCallIndex(agent, signature);
      const key = buildTraceCacheKey({
        project,
        testId: options.testId,
        target: options.target,
        signature,
        callIndex,
        agent,
        policyVersion: REPLAY_POLICY_VERSION,
        actor: options.actor,
      });
      const keyHash = traceCacheKeyHash(previousKey === undefined ? key : { ...key, previousKey });
      if (kind === 'act') previousKey = keyHash;
      return {
        keyHash,
        context: keyContext(key),
        step: {
          testId: options.testId,
          targetId: options.target.targetId,
          instructionDigest: signature.instructionDigest,
          paramsDigest: signature.paramsDigest,
          callIndex,
          agent: agent.name,
          ...(options.actor === undefined ? {} : { actor: options.actor }),
        },
      };
    },
    staged: [],
  };
}

function recordingAdvice(cache: ResolvedCacheConfig, source: CacheStrictSource, projectRoot: string, recording: 'stale' | 'missing'): string {
  const off = [
    ...(source.flag ? ['without --strict-cache'] : []),
    ...(source.config ? ['with cache.strict set to false'] : []),
  ].join(' and ');
  const run = `${recording === 'stale' ? 're-record' : 'record'} it with a read-write run ${off}`;
  if (cache.store !== undefined) return `${run}; the run writes the new entry to the configured cache.store`;
  const where = displayPath(projectRoot, cache.dir);
  return insideProjectRoot(projectRoot, cache.dir)
    ? `${run} and commit the ${recording === 'stale' ? 'changed' : 'new'} entry under ${where}`
    : `${run}; the run writes the new entry under ${where}`;
}
