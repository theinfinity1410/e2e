import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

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

export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  const leaf = firstLeaf(node, skipButtons, except);
  return (leaf?.text ?? leaf?.name)?.trim();
}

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

export function enclosingRow(id: string, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): RedactedNode | undefined {
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const parent = nodes.get(key);
    if (!parent || parent.role === 'dialog' || parent.role === 'alert' || parent.role === 'alertdialog') break;
    if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') return parent;
  }
  return undefined;
}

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

export function rowLabel(row: RedactedNode, except: string | undefined, leaf: string | undefined, groups: readonly string[] = []): string | undefined {
  const name = groups.length || !leaf ? ownLabel(row) : undefined;
  const labels = [...groups, ...rowButtons(row, except).map((button) => button.label), leaf, name].filter(Boolean);
  const label = labels.length > 1 ? JSON.stringify(labels) : labels[0];
  return label && collapseText(label);
}

export function resultScopeLabel(parent: RedactedNode, resultId?: string): string | undefined {
  if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') {
    return rowLabel(parent, resultId, firstLeafText(parent, true, resultId));
  }
  const label = ownLabel(parent);
  return label && collapseText(label);
}

export function priorScopeLabel(parent: RedactedNode): string | undefined {
  return resultScopeLabel(parent, firstLeaf(parent, true)?.ref.id);
}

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
    if (priorResult !== undefined || firstLeafText(before, true, firstLeaf(before, true)?.ref.id) !== leaf) return undefined;
  }
  return rowLabel(before, priorResult, leaf);
}

export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
