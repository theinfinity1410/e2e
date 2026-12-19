import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

/** The first readable leaf under a container, excluding whole button subtrees in rows. */
export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  for (const child of node.children ?? []) {
    if (child.ref.id === except || (skipButtons && child.role === 'button')) continue;
    if (except && child.role === 'button' && ownLabel(child)) return ownLabel(child);
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own !== '') return own;
    const deeper = firstLeafText(child, skipButtons, except);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/** Identify a result's parent independently of the value that changes on success. */
export function resultScopeLabel(parent: RedactedNode, resultId?: string): string | undefined {
  const row = parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article';
  const label = row ? firstLeafText(parent, true, resultId) ?? ownLabel(parent) ?? firstLeafText(parent, false, resultId) : ownLabel(parent);
  return label && collapseText(label);
}

/** A container's own name or text, when it has one. */
export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
