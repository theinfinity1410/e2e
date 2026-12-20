import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

/** The first readable leaf under a container, excluding whole button subtrees in rows. */
function firstLeaf(node: RedactedNode, skipButtons: boolean, except?: string): RedactedNode | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden || child.ref.id === except || (skipButtons && child.role === 'button')) continue;
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own !== '') return child;
    const deeper = firstLeaf(child, skipButtons, except);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/** Text of the first visible leaf that can identify this container. */
export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  const leaf = firstLeaf(node, skipButtons, except);
  return (leaf?.text ?? leaf?.name)?.trim();
}

/** A document heading can distinguish two regions that share a generic accessible name. */
export function sectionHeading(node: RedactedNode): string | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden) continue;
    if (child.role === 'heading') return ownLabel(child) ?? firstLeafText(child);
    if (!child.role || child.role === 'generic' || child.role === 'other') {
      const heading = sectionHeading(child);
      if (heading) return heading;
    }
  }
  return undefined;
}

/** A nested action group can be identical in every row. */
export function enclosingRow(id: string, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): RedactedNode | undefined {
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const parent = nodes.get(key);
    if (!parent || parent.role === 'dialog' || parent.role === 'alert' || parent.role === 'alertdialog') break;
    if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') return parent;
  }
  return undefined;
}

/** In a row the title can be any sibling, including one after a shared action. */
function rowButtons(row: RedactedNode, except?: string): { id: string; label: string }[] {
  const buttons: { id: string; label: string }[] = [];
  const visit = (node: RedactedNode) => {
    if (node.states?.hidden || node.ref.id === except) return;
    if (node.role === 'button') {
      const label = ownLabel(node) ?? firstLeafText(node);
      if (label) buttons.push({ id: node.ref.id, label });
    } else {
      node.children?.forEach(visit);
    }
  };
  visit(row);
  return buttons;
}

/** A shared status or a shared action group alone cannot distinguish recycled rows. */
export function rowLabel(row: RedactedNode, except: string | undefined, leaf: string | undefined, groups: readonly string[] = []): string | undefined {
  // A list item's accessible name can include the status being checked.
  const name = groups.length || !leaf ? ownLabel(row) : undefined;
  const labels = [...groups, ...rowButtons(row, except).map((button) => button.label), leaf, name].filter(Boolean);
  const label = labels.length > 1 ? JSON.stringify(labels) : labels[0];
  return label && collapseText(label);
}

/** Identify a result's parent independently of the value that changes on success. */
export function resultScopeLabel(parent: RedactedNode, resultId?: string): string | undefined {
  if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') {
    return rowLabel(parent, resultId, firstLeafText(parent, true, resultId));
  }
  const label = ownLabel(parent);
  return label && collapseText(label);
}

/** A text locator may not find the old status preceding a row title. Keep all sibling controls in the comparison. */
export function priorScopeLabel(parent: RedactedNode): string | undefined {
  return resultScopeLabel(parent, firstLeaf(parent, true)?.ref.id);
}

/** A tap may replace or remove its own button. Every other row identifier must survive. */
export function scopeBeforeTap(before: RedactedNode, after: RedactedNode, tapped: string, priorResult: string | undefined, result: string): string | undefined {
  if (before.role !== after.role || !['row', 'listitem', 'article'].includes(before.role ?? '')) return undefined;
  const prior = rowButtons(before, priorResult);
  const index = prior.findIndex((button) => button.id === tapped);
  if (index < 0) return undefined;
  const next = rowButtons(after, result);
  if (next.length === prior.length) next.splice(index, 1);
  prior.splice(index, 1);
  if (prior.length !== next.length || prior.some((button, i) => button.label !== next[i]?.label)) return undefined;
  const leaf = firstLeafText(after, true, result);
  if (!leaf && (ownLabel(before) !== ownLabel(after) || (!prior.length && !ownLabel(after)))) return undefined;
  if (firstLeafText(before, true, priorResult) !== leaf) {
    // A text locator may miss the old status preceding the row title.
    if (priorResult !== undefined || firstLeafText(before, true, firstLeaf(before, true)?.ref.id) !== leaf) return undefined;
  }
  return rowLabel(before, priorResult, leaf);
}

/** A container's own name or text, when it has one. */
export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
