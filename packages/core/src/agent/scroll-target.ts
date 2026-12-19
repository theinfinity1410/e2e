import { MAIN_LIST_SHARE } from '../cache/relocate.ts';
import { overlapShare, viewportShare, type Box } from '../internal/geometry.ts';
import { ReplayTarget } from './replay.ts';
import type { ExecutorTarget } from './executor.ts';
import { nodeGone, type ObservationFeed, type Resolved } from './observation-feed.ts';
import type { RedactedNode, SemanticAgentObservation } from './observation.ts';

const SAME_PLACE_OVERLAP = 0.5;

export function resolveScrollTarget(feed: ObservationFeed, target: ExecutorTarget): Resolved | undefined {
  if (target instanceof ReplayTarget) return feed.resolve(target);
  const { id, node, observation } = feed.lookup(target);
  if (node !== undefined) return { node, observation };
  const seen = feed.lastSeen(id);
  const box = seen?.node.rect;
  if (seen === undefined || box === undefined) throw nodeGone(id, observation);
  const again = samePlace(observation, seen.node.role, box);
  if (again !== undefined) return { node: again, observation };
  if (viewportShare(box, seen.observation.viewport) >= MAIN_LIST_SHARE) return undefined;
  throw nodeGone(id, observation);
}

export function samePlace(observation: SemanticAgentObservation, role: string | undefined, box: Box): RedactedNode | undefined {
  let best: { node: RedactedNode; overlap: number } | undefined;
  for (const node of observation.nodes.values()) {
    if (node.role !== role || node.rect === undefined || node.states?.hidden === true) continue;
    const overlap = overlapShare(node.rect, box);
    if (overlap >= SAME_PLACE_OVERLAP && (best === undefined || overlap > best.overlap)) best = { node, overlap };
  }
  return best?.node;
}
