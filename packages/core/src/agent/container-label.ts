import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

/** The first readable leaf under a container, excluding whole button subtrees in rows. */
export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  for (const child of node.children ?? []) {
    if (child.ref.id === except || (skipButtons && child.role === 'button')) continue;
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own !== '') return own;
    const deeper = firstLeafText(child, skipButtons, except);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/** A nested action group can be identical in every row. */
export function enclosingRow(id: string, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): RedactedNode | undefined {
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const parent = nodes.get(key);
    if (!parent || parent.role === 'alert' || parent.role === 'alertdialog') break;
    if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') return parent;
  }
  return undefined;
}

/** In a button-only row the title can be any sibling, including one after a shared action. */
export function rowButtonLabels(row: RedactedNode, except?: string): string[] {
  const labels: string[] = [];
  const visit = (node: RedactedNode) => {
    if (node.ref.id === except) return;
    if (node.role === 'button') {
      const label = ownLabel(node) ?? firstLeafText(node);
      if (label) labels.push(label);
    } else {
      node.children?.forEach(visit);
    }
  };
  visit(row);
  return labels;
}

/** Keep sibling labels separate even when they contain punctuation. */
export function rowButtons(row: RedactedNode, except?: string): string | undefined {
  const labels = rowButtonLabels(row, except);
  return labels.length > 1 ? JSON.stringify(labels) : labels[0];
}

/** Identify a result's parent independently of the value that changes on success. */
export function resultScopeLabel(parent: RedactedNode, resultId?: string): string | undefined {
  const row = parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article';
  const label = row ? firstLeafText(parent, true, resultId) ?? ownLabel(parent) ?? rowButtons(parent, resultId) : ownLabel(parent);
  return label && collapseText(label);
}

/** A container's own name or text, when it has one. */
export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
