import { canonicalDigest, sha256Hex } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { KEY_CONTEXT_FIELDS, TRACE_SCHEMA_VERSION, type ActionTrace, type TraceKeyContext } from './trace.ts';

export type TraceCacheKind = 'act' | 'assert';

export interface TraceCacheKey {
  readonly previousKey?: string;
  readonly specVersion: '0.1';
  readonly cacheSchema: typeof TRACE_SCHEMA_VERSION;
  readonly project: string;
  readonly testId: string;
  readonly targetId: string;
  readonly platform: string;
  readonly engineName: string;
  readonly kind: TraceCacheKind;
  readonly callIndex: number;
  readonly instructionDigest: string;
  readonly paramsDigest: string;
  readonly appIdentity: string;
  readonly agent: string;
  readonly agentContextDigest: string;
  readonly policyVersion: string;
  readonly actor?: string;
}

export interface CacheAgentIdentity {
  readonly name: string;
  readonly context: string | undefined;
}

export interface CacheTargetIdentity {
  readonly targetId: string;
  readonly platform: string;
  readonly engineName: string;
  readonly appIdentity: string;
}

export function normalizeInstruction(instruction: string): string {
  return instruction.replace(/\r\n?/gu, '\n').normalize('NFC').trim();
}

export function instructionDigest(instruction: string): string {
  return sha256Hex(normalizeInstruction(instruction));
}

export function paramsDigest(params: Readonly<Record<string, JsonValue>> | undefined): string {
  return canonicalDigest(params ?? {});
}

export function projectIdentity(projectId: string): string {
  return sha256Hex(projectId);
}

export interface TraceCallSignature {
  readonly kind: TraceCacheKind;
  readonly instructionDigest: string;
  readonly paramsDigest: string;
}

export function traceCallSignature(
  kind: TraceCacheKind,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
): TraceCallSignature {
  return {
    kind,
    instructionDigest: instructionDigest(instruction),
    paramsDigest: paramsDigest(params),
  };
}

function traceCallSignatureKey(signature: TraceCallSignature): string {
  return `${signature.kind}:${signature.instructionDigest}:${signature.paramsDigest}`;
}

export function createCallIndexer(): (signature: TraceCallSignature) => number {
  const seen = new Map<string, number>();
  return (signature) => {
    const mapKey = traceCallSignatureKey(signature);
    const count = seen.get(mapKey) ?? 0;
    seen.set(mapKey, count + 1);
    return count;
  };
}

export function buildTraceCacheKey(parts: {
  readonly project: string;
  readonly testId: string;
  readonly target: CacheTargetIdentity;
  readonly signature: TraceCallSignature;
  readonly callIndex: number;
  readonly agent: CacheAgentIdentity;
  readonly policyVersion: string;
  readonly actor?: string | undefined;
}): TraceCacheKey {
  return {
    specVersion: '0.1',
    cacheSchema: TRACE_SCHEMA_VERSION,
    project: parts.project,
    testId: parts.testId,
    targetId: parts.target.targetId,
    platform: parts.target.platform,
    engineName: parts.target.engineName,
    kind: parts.signature.kind,
    callIndex: parts.callIndex,
    instructionDigest: parts.signature.instructionDigest,
    paramsDigest: parts.signature.paramsDigest,
    appIdentity: parts.target.appIdentity,
    agent: parts.agent.name,
    agentContextDigest: sha256Hex(parts.agent.context ?? ''),
    policyVersion: parts.policyVersion,
    ...(parts.actor === undefined ? {} : { actor: parts.actor }),
  };
}

export function traceCacheKeyHash(key: TraceCacheKey): string {
  return canonicalDigest(key);
}

export function keyContext(key: TraceKeyContext): TraceKeyContext {
  return Object.fromEntries(KEY_CONTEXT_FIELDS.map((field) => [field, key[field]])) as TraceKeyContext;
}

/** Same call across configuration changes. Never used to authorize replay. */
export function callDigest(step: ActionTrace['recordedFor']): string | undefined {
  if (!step) return undefined;
  if ('callDigest' in step) return step.callDigest ?? undefined;
  const { testId, targetId, callIndex, agent, actor, identityDigest } = step;
  if (step.paramsDigest === undefined || callIndex === undefined || agent === undefined) return undefined;
  return canonicalDigest([testId, targetId, step.instructionDigest, step.paramsDigest, callIndex, agent, identityDigest ?? null, actor ?? null]);
}

/** Short per-field fingerprints only explain misses. The full cache key still gates every hit. */
export function contextFingerprint(context: ActionTrace['keyedBy']): string | undefined {
  if (typeof context !== 'object') return context;
  return KEY_CONTEXT_FIELDS.map((field) => sha256Hex(context[field]).slice(0, 8)).join('');
}

/** How each part of a key's context reads in a sentence, and whether its value means anything to a reader. */
const KEY_CONTEXT_WORDS: Readonly<Record<keyof TraceKeyContext, { readonly name: string; readonly shown: boolean }>> = {
  cacheSchema: { name: 'the cache format', shown: true },
  policyVersion: { name: 'the replay policy', shown: true },
  project: { name: 'the projectId', shown: false },
  platform: { name: 'the platform', shown: true },
  engineName: { name: 'the engine', shown: true },
  appIdentity: { name: "the app identity (the target's, else the engine's) or environment", shown: false },
  agentContextDigest: { name: "the agent's context (its context, or the test's agentContext)", shown: false },
};

/**
 * What differs between the context an entry was recorded under and this
 * run's: `the engine (web -> mobile)`, `the app's identity ...`. Empty
 * when nothing differs or the entry recorded no context.
 */
export function keyContextChanges(recorded: ActionTrace['keyedBy'], now: TraceKeyContext): string[] {
  if (recorded === undefined) return [];
  if (typeof recorded === 'string') {
    const nowFingerprint = contextFingerprint(now)!;
    return KEY_CONTEXT_FIELDS.flatMap((field, i) => {
      const from = i * 8;
      return recorded.slice(from, from + 8) === nowFingerprint.slice(from, from + 8) ? [] : [KEY_CONTEXT_WORDS[field].name];
    });
  }
  return KEY_CONTEXT_FIELDS.flatMap((field) => {
    if (recorded[field] === now[field]) return [];
    const { name, shown } = KEY_CONTEXT_WORDS[field];
    return [shown ? `${name} (${recorded[field]} -> ${now[field]})` : name];
  });
}
