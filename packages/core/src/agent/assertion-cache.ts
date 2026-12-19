import { assertionHolds, readChecks, resultText, type ReplayCheck } from '../cache/checks.ts';
import { recordedProvenance } from '../cache/recorder.ts';
import { resultLocator } from '../cache/relocate.ts';
import { readRecording } from '../cache/store.ts';
import { sha256Hex } from '../internal/ids.ts';
import type { JsonValue, VisionMode } from '../types.ts';
import type { AgentContext, AgentSelection } from './invocation.ts';
import type { AgentObservation, SemanticAgentObservation } from './observation.ts';
import type { JudgmentResponse } from './protocol.ts';

/** A selected total cannot rule out a contradicting total elsewhere. Reuse only the same judge evidence. */
function evidenceDigest(screen: SemanticAgentObservation): string {
  const text = screen.text.replace(/^( *)#\S+/gmu, '$1#');
  return sha256Hex(JSON.stringify([screen.judgedLocation?.text, screen.viewport.width, screen.viewport.height, text]));
}

function resolveChecks(screen: SemanticAgentObservation, picks: NonNullable<JudgmentResponse['verify']>): readonly ReplayCheck[] | undefined {
  return readChecks(picks.map(({ node: id, check }) => {
    const node = screen.nodes.get(id.replace(/^#/u, ''));
    if (!node || node.states?.hidden || node.states?.secure) return undefined;
    const locator = resultLocator(node, check, screen.nodes, screen.parents);
    return locator && { ...locator, check, ...(check === 'exact' ? { expected: resultText(node) } : {}) };
  }));
}

/** Recheck a fresh observation without executing any recorded action. A miss still gets a live judge. */
export async function judgeAssertion(
  runtime: AgentContext,
  agent: AgentSelection,
  screen: AgentObservation,
  request: { instruction: string; params: Readonly<Record<string, JsonValue>> | undefined; vision: VisionMode; hasUniqueParams: boolean },
  judge: (record: boolean) => Promise<JudgmentResponse>,
): Promise<JudgmentResponse> {
  const cache = runtime.cache;
  const { instruction, params, vision } = request;
  if (!cache || vision || request.hasUniqueParams || screen.kind !== 'semantic') return judge(false);
  if (screen.truncated || screen.pixels) return judge(false);
  const { name, agentContext } = agent;
  const claim = cache.claimKey('assert', instruction, params, { name, context: agentContext });
  const { keyHash } = claim;
  const assertionDigest = evidenceDigest(screen);
  const nodes = [...screen.nodes.values()];
  const read = cache.replayEligible ? await readRecording(cache.store, keyHash) : undefined;
  const saved = read?.status === 'hit' ? read.entry.payload : undefined;
  const details = { entry: keyHash, replayedActions: 0, totalActions: 0 };
  if (saved?.assertionDigest === assertionDigest && assertionHolds(saved.verify, nodes)) {
    runtime.steps.attachAgentDetails({ cache: { ...details, mode: 'self-finalized' } });
    return { protocolVersion: 'agent-judgment-2', verdict: 'holds', explanation: 'Verified the recorded assertion on the current screen.' };
  }
  if (read && read.status !== 'miss' && read.edited) {
    runtime.steps.attachAgentDetails({ cache: {
      ...details, mode: 'missed', reason: saved ? 'end-mismatch' : 'invalid-entry',
      detail: 'The edited assertion recording no longer matches. Fix or delete it to record again.',
    } });
    return judge(false);
  }
  if (saved) runtime.steps.attachAgentDetails({ cache: { ...details, mode: 'missed', reason: 'end-mismatch' } });
  if (cache.mode !== 'read-write') return judge(false);

  const judgment = await judge(true);
  if (judgment.verdict !== 'holds' || !judgment.verify?.length) return judgment;
  const verify = resolveChecks(screen, judgment.verify);
  if (!verify || !assertionHolds(verify, nodes)) return judgment;
  if (verify.some((check) => Object.values(check).some((value) => runtime.redact(value) !== value))) return judgment;
  const step = runtime.steps.trackCompletion();
  if (!step) return judgment;
  if (!saved) runtime.steps.attachAgentDetails({ cache: { ...details, mode: 'missed', reason: 'no-entry' } });
  cache.staged.push({
    kind: 'write', step, keyHash, prompt: () => runtime.redact(instruction),
    trace: {
      actions: [], assertionDigest, verify, summary: 'Verify the assertion on the current screen',
      executor: { name: 'agent.assert' },
      recordedFor: recordedProvenance(claim.step, runtime.redact),
      keyedBy: claim.context,
    },
  });
  return judgment;
}
