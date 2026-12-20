/**
 * Deterministic target relocation.
 *
 * Re-finds a recorded target descriptor in a fresh observation: exactly one
 * node must match, or replay diverges. This is the conservative public
 * ReplayPolicy — no scoring, no vision, no fuzzy matching beyond reading a
 * minted test id by its shape (`descriptorTiers`). A tuned policy may
 * replace it behind the same seam; the fail-closed contract (one match or
 * hand off) is not tunable.
 *
 * Candidates are compared through the same `describeTarget` projection the
 * recorder used, so redaction, whitespace collapsing, and bounding cannot
 * make a node unequal to its own recording.
 */

import { enclosingRow, resultScopeLabel, sectionHeading } from '../agent/container-label.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { containerKey, describeTarget, parentsOf, type Placement } from '../agent/actions.ts';
import type { TracePosition, TraceTargetDescriptor } from './trace.ts';

export const REPLAY_POLICY_VERSION = 'conservative/6';

export const MAIN_LIST_SHARE = 0.5;

export type RelocationFailure = 'target-not-found' | 'target-ambiguous';

export type RelocationResult =
  | { readonly kind: 'found'; readonly id: string }
  | { readonly kind: 'failed'; readonly failure: 'target-not-found' }
  | { readonly kind: 'failed'; readonly failure: 'target-ambiguous'; readonly candidates: readonly string[]; readonly twinLeft?: true };

export type DescriptorField = keyof TraceTargetDescriptor;

interface DescribedNode {
  readonly id: string;
  readonly descriptor: TraceTargetDescriptor;
}

const IDENTITY_FIELDS: readonly DescriptorField[] = ['role', 'name', 'testId', 'placeholder', 'inputPurpose'];

const IDENTITY_FIELDS_WITH_TEXT: readonly DescriptorField[] = [...IDENTITY_FIELDS, 'text'];

function isAnonymous(descriptor: TraceTargetDescriptor): boolean {
  return (
    descriptor.testId === undefined &&
    descriptor.name === undefined &&
    descriptor.text === undefined &&
    descriptor.placeholder === undefined
  );
}

/**
 * Whether a descriptor can identify a node at all. Role or selector alone
 * cannot: a wrong match acts on the wrong control, so such a descriptor is
 * not relocatable. An anonymous one
 * is relocatable by its recorded place only when that place means something
 * on the next screen: it was the one unnamed control of its role, or it sits
 * in a named container (`within`) that tells it from its twins. A place
 * counted among twins with no container is an order, and rows that reorder
 * would hand the action to the wrong one, so such a target hands off.
 */
export function isRelocatableDescriptor(descriptor: TraceTargetDescriptor): boolean {
  return isWrappedButton(descriptor) || !isAnonymous(descriptor) || (descriptor.role !== undefined && isPlaced(descriptor));
}

function isPlaced(descriptor: TraceTargetDescriptor): boolean {
  const { position } = descriptor;
  return position !== undefined && (position.of === 1 || descriptor.within !== undefined);
}

function withoutTestId(descriptor: TraceTargetDescriptor): TraceTargetDescriptor {
  const { testId: _testId, ...semantic } = descriptor;
  return semantic;
}

export interface DescriptorTier {
  readonly kind: 'strict' | 'semantic' | 'shape';
  readonly descriptor: TraceTargetDescriptor;
}

export function descriptorTiers(descriptor: TraceTargetDescriptor): readonly DescriptorTier[] {
  if (!isRelocatableDescriptor(descriptor)) return [];
  const strict: DescriptorTier = { kind: 'strict', descriptor };
  if (descriptor.testId === undefined || (isIdTarget(descriptor) && testIdShape(descriptor.testId) === undefined)) return [strict];
  const semantic = withoutTestId(descriptor);
  if (isRelocatableDescriptor(semantic) && !isAnonymous(semantic)) return [strict, { kind: 'semantic', descriptor: semantic }];
  const shape = testIdShape(descriptor.testId);
  return shape === undefined ? [strict] : [strict, { kind: 'shape', descriptor: { ...descriptor, testId: shape } }];
}

export function tierView(tier: DescriptorTier, candidate: TraceTargetDescriptor): TraceTargetDescriptor | undefined {
  if (tier.kind !== 'shape') return candidate;
  return descriptorTiers(candidate).find((rung) => rung.kind === 'shape')?.descriptor;
}

function matchesByPlace(tier: DescriptorTier): boolean {
  return tier.kind === 'shape' || (isAnonymous(tier.descriptor) && !isWrappedButton(tier.descriptor));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const MINTED_TEST_ID_PART: readonly RegExp[] = [
  /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i,
  /^(?=(?:\D*\d){2})(?=.*[A-Za-z])[A-Za-z0-9]{8,}$/,
  /^1[5-9]\d{8}(?:\d{3})?$/,
];

function testIdShape(testId: string): string | undefined {
  const shape = testId
    .replace(UUID, '#')
    .split(/([-_:./]+)/)
    .map((part, index) => (index % 2 === 0 && MINTED_TEST_ID_PART.some((pattern) => pattern.test(part)) ? '#' : part))
    .join('');
  return shape === testId ? undefined : shape;
}

export function fieldsEqual(
  recorded: TraceTargetDescriptor,
  candidate: TraceTargetDescriptor,
  fields: readonly DescriptorField[],
): boolean {
  return fields.every((field) => recorded[field] === undefined || candidate[field] === recorded[field]);
}

function fieldsIdentical(
  recorded: TraceTargetDescriptor,
  candidate: TraceTargetDescriptor,
  fields: readonly DescriptorField[],
): boolean {
  return fields.every((field) => candidate[field] === recorded[field]);
}

/**
 * Descriptor projections per observation. A replay relocates every recorded
 * action, in two tiers, against the same node map (and again per settling
 * retry). The projection of
 * a node is a pure function of the node: it is computed once per observation
 * and shared by every lookup into it.
 */
const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly DescribedNode[]>();

function describeNodes(nodes: ReadonlyMap<string, RedactedNode>): readonly DescribedNode[] {
  const cached = projections.get(nodes);
  if (cached !== undefined) return cached;
  const described: DescribedNode[] = [];
  for (const [id, node] of nodes) {
    const descriptor = describeTarget(node);
    if (descriptor !== undefined) described.push({ id, descriptor });
  }
  projections.set(nodes, described);
  return described;
}

/** A bounded or generated ID is not a durable key on its own. */
function stableId(node: RedactedNode): string | undefined {
  const id = node.testId;
  return id && id === describeTarget(node)?.testId && !id.includes('<secret:') && testIdShape(id) === undefined ? id : undefined;
}

/** Select once from the observed node. A later replay never falls back from an ambiguous locator. */
export function resultLocator(node: RedactedNode, check: unknown, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>) {
  const scope = recordingIdScope(node, undefined, nodes, parents);
  if (scope === 'ambiguous') return undefined;
  const testId = stableId(node);
  let within = scope?.withinTestId;
  if (!within) {
    const row = enclosingRow(node.ref.id, nodes, parents);
    if (row) {
      within = stableId(row);
      if (!within) return undefined;
    }
  }
  const parent = within && [...nodes.values()].find((candidate) => candidate.testId === within);
  const withinLabel = parent && resultScopeLabel(parent, node.ref.id);
  const scoped = within ? { within, ...(withinLabel && { withinLabel }) } : {};
  const needsLabel = check === 'visible' && (node.name || node.text || node.value);
  if (testId && scope && !needsLabel) return { ...scoped, testId };
  if (node.role && node.name && check !== 'pattern') return { ...scoped, role: node.role, name: node.name };
  if (node.text && check !== 'pattern') return { ...scoped, text: node.text };
  return node.role ? { ...scoped, role: node.role } : undefined;
}

/** A nested dialog owns its own message. A button's label cannot prove what it confirms. */
function showsMessage(node: RedactedNode, message: string): boolean {
  if (node.states?.hidden || node.states?.secure || node.role === 'button') return false;
  if (node.text === message || (!node.children?.length && node.name === message)) return true;
  return node.children?.some((child) => !isDialog(child) && showsMessage(child, message)) ?? false;
}

/** Native alerts and regular dialogs both scope their confirmation buttons. */
function isDialog(node: RedactedNode): boolean {
  return node.role === 'alert' || node.role === 'alertdialog' || node.role === 'dialog';
}

/** Only the nearest visible dialog owns the control. */
export function enclosingAlert(id: string, nodes: ReadonlyMap<string, RedactedNode>, message?: string): RedactedNode | undefined {
  const parents = parentsOf(nodes);
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const node = nodes.get(key);
    if (!node || node.states?.hidden) return undefined;
    if (isDialog(node)) return message === undefined || showsMessage(node, message) ? node : undefined;
  }
  return undefined;
}

/** A neutral wrapper with a single button can carry its stable identity. */
function wrapperId(node: RedactedNode, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): string | undefined {
  if (node.role !== 'button' || node.testId) return undefined;
  const parent = nodes.get(parents.get(node.ref.id) ?? '');
  if (!parent || parent.children?.length !== 1) return undefined;
  if (parent.role || parent.name || parent.text) return undefined;
  const id = stableId(parent);
  if (!id || describeNodes(nodes).filter(({ descriptor }) => descriptor.testId === id).length !== 1) return undefined;
  for (let key = parents.get(parent.ref.id); key !== undefined; key = parents.get(key)) {
    const ancestor = nodes.get(key);
    if (!ancestor || ancestor.role === 'row' || ancestor.role === 'listitem' || ancestor.role === 'article') return undefined;
  }
  return id;
}

/** Choose the scope once, while the recorder still knows which control was used. */
export function recordingIdScope(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
  parents: ReadonlyMap<string, string>,
): Placement['idScope'] {
  const testId = stableId(node);
  if (testId === undefined) {
    const withinTestId = wrapperId(node, nodes, parents);
    return withinTestId ? { withinTestId, ...(within && { within }) } : undefined;
  }
  const alone = (scope: TraceTargetDescriptor) =>
    tierMatches({ kind: 'strict', descriptor: { testId, ...scope } }, nodes, scope.within).length === 1;
  const unique = alone({});
  const record = enclosingRow(node.ref.id, nodes, parents);
  let needsScope = !unique;
  // A lone Delete button still belongs to its row. In contrast, the first
  // leaf of an unnamed layout group can just be a calculator display.
  for (let id = parents.get(node.ref.id); id !== undefined; id = parents.get(id)) {
    const parent = nodes.get(id);
    if (parent === undefined) break;
    if (record && parent !== record) continue;
    const row = parent === record;
    const section = parent.role === 'region' || parent.role === 'group';
    const labelled = isDialog(parent) || (parent.role === 'group' && (parent.name || parent.text))
      || (section && within !== undefined && (parent.name || parent.text || sectionHeading(parent)));
    if (unique && !row && !labelled) continue;
    const withinTestId = stableId(parent);
    if (withinTestId !== undefined && alone({ withinTestId })) {
      // Virtualized rows can reuse the same ID for a different record.
      return (row || labelled) && within !== undefined ? { withinTestId, within } : { withinTestId };
    }
    if (row || labelled) {
      needsScope = true;
      break;
    }
  }
  if (!needsScope) return {};
  if (within !== undefined && alone({ within })) return { within };
  // A shared ID may label controls with distinct names. Never choose
  // between identical copies by their order in a changing list.
  const target = describeTarget(node)!;
  return tierMatches({ kind: 'strict', descriptor: target }, nodes, within).length === 1 ? undefined : 'ambiguous';
}

function isWrappedButton(target: TraceTargetDescriptor): boolean {
  return target.role === 'button' && !!target.withinTestId && isAnonymous(target);
}

/** A recorded ID stands alone. Neither a matching label nor a pixel can settle a duplicate. */
export function isIdTarget(target: TraceTargetDescriptor): boolean {
  return isWrappedButton(target) || (target.testId !== undefined && target.position === undefined && target.name === undefined && target.text === undefined);
}

/**
 * Relocates one descriptor against the nodes of a fresh observation, tier by
 * tier (`descriptorTiers`), each exactly-one-or-diverge. Ambiguity at any
 * tier diverges immediately: two candidates sharing the matched identity
 * cannot be told apart by waiting, and acting on either would be a guess.
 * The one exception is a recorded `position`: the recording itself found the
 * same twins and noted which one it acted on, so the same count of twins
 * resolves to the same one; any other count diverges as before.
 */
export function relocateDescriptor(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): RelocationResult {
  const { ids: matches, tier } = matchingIds(descriptor, nodes);
  if (tier === undefined) return { kind: 'failed', failure: 'target-not-found' };
  const { position } = descriptor;
  const toldByText =
    matches.length === 1 &&
    descriptor.name === undefined &&
    descriptor.testId !== undefined &&
    descriptor.text !== undefined &&
    descriptor.twinsWithoutTestId !== true &&
    describeNodes(nodes).find((candidate) => candidate.id === matches[0])?.descriptor.text === descriptor.text;
  const countedNamed =
    tier.kind === 'strict' && position !== undefined && position.of > 1 && !toldByText && !descriptorTiers(descriptor).some(matchesByPlace);
  const twinned = descriptor.countedOnEarlierLook !== true && (countedNamed || (tier.kind === 'semantic' && descriptor.twinsWithoutTestId === true));
  const alone = matchesByPlace(tier) ? position?.of === 1 : !twinned;
  const positioned = position !== undefined && position.of === matches.length ? matches[position.index] : undefined;
  const id = matches.length === 1 && alone ? matches[0] : positioned;
  if (id !== undefined) {
    if (descriptor.alertText !== undefined && !enclosingAlert(id, nodes, descriptor.alertText)) {
      return { kind: 'failed', failure: 'target-not-found' };
    }
    if (descriptor.actionLabel !== undefined || descriptor.actionLabelPattern !== undefined) {
      const control = describeTarget(nodes.get(id)!);
      const label = control?.name ?? control?.text;
      // Only a counter explicitly marked in YAML may vary. A parenthesized year can name the record.
      const pattern = descriptor.actionLabelPattern;
      const matchesLabel = pattern === undefined ? label === descriptor.actionLabel
        : label !== pattern && label?.replace(/ \(\d+\)$/u, ' ({integer})') === pattern;
      if (!matchesLabel) return { kind: 'failed', failure: 'target-not-found' };
    }
    return { kind: 'found', id };
  }
  return { kind: 'failed', failure: 'target-ambiguous', candidates: matches, ...(matches.length === 1 && twinned ? { twinLeft: true } : {}) };
}

function matchingIds(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): { readonly ids: readonly string[]; readonly tier?: DescriptorTier } {
  for (const tier of descriptorTiers(descriptor)) {
    if (tier.kind === 'shape' && !isPlaced(descriptor)) continue;
    const matches = tierMatches(tier, nodes, descriptor.within);
    if (matches.length > 0) return { ids: matches, tier };
  }
  return { ids: [] };
}

function tierMatches(tier: DescriptorTier, nodes: ReadonlyMap<string, RedactedNode>, within: string | undefined): string[] {
  const candidates = describeNodes(nodes);
  let parents: ReadonlyMap<string, string> | undefined;
  const recorded = tier.descriptor;
  if (isWrappedButton(recorded)) {
    const wrappers = [...nodes.values()].filter((node) => node.testId === recorded.withinTestId);
    const child = wrappers.length === 1 ? wrappers[0]?.children?.[0] : undefined;
    parents = parentsOf(nodes);
    if (!child || wrapperId(child, nodes, parents) !== recorded.withinTestId) return [];
    if (within !== undefined && containerKey(child.ref.id, nodes, parents) !== within) return [];
    return [child.ref.id];
  }
  const equal = isAnonymous(recorded) ? fieldsIdentical : fieldsEqual;
  const byId = isIdTarget(recorded);
  const fields = recorded.testId === undefined && recorded.name === undefined ? IDENTITY_FIELDS_WITH_TEXT : IDENTITY_FIELDS;
  const scope = recorded.withinTestId;
  const containers = scope === undefined ? [] : candidates.filter((candidate) => candidate.descriptor.testId === scope);
  if (scope !== undefined && containers.length !== 1) return [];
  const parent = containers[0]?.id;
  const matches = candidates.filter((candidate) => {
    const view = tierView(tier, candidate.descriptor);
    if (view === undefined) return false;
    if (byId ? recorded.testId !== view.testId : !equal(recorded, view, fields)) return false;
    if (parent !== undefined) {
      parents ??= parentsOf(nodes);
      let id = parents.get(candidate.id);
      while (id !== undefined && id !== parent) id = parents.get(id);
      if (id === undefined) return false;
    }
    if (within === undefined) return true;
    parents ??= parentsOf(nodes);
    return containerKey(candidate.id, nodes, parents) === within;
  });
  // Check the role and input purpose only after uniqueness. A different
  // role on one of two copies cannot disambiguate a duplicated ID.
  if (byId && matches.length === 1 && !fieldsEqual(recorded, matches[0]!.descriptor, fields)) return [];
  return matches.map((candidate) => candidate.id);
}

export function relocationGroupCounter(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): ((current: ReadonlyMap<string, RedactedNode>, eligible: (node: RedactedNode | undefined) => boolean) => number) | undefined {
  const { tier } = matchingIds(descriptor, nodes);
  if (tier === undefined) return undefined;
  return (current, eligible) => tierMatches(tier, current, descriptor.within).filter((id) => eligible(current.get(id))).length;
}

export function matchedTierRank(descriptor: TraceTargetDescriptor, nodes: ReadonlyMap<string, RedactedNode>): number | undefined {
  const { tier } = matchingIds(descriptor, nodes);
  return tier === undefined ? undefined : descriptorTiers(descriptor).findIndex((rung) => rung.kind === tier.kind);
}

export function hasTwinsWithoutTestId(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
): boolean {
  const described = describeTarget(node);
  if (described === undefined) return false;
  const semantic = descriptorTiers(described).find((tier) => tier.kind === 'semantic');
  return semantic !== undefined && tierMatches(semantic, nodes, within).length > 1;
}

const MAX_POSITIONED_TWINS = 1000;

export function describePosition(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
): TracePosition | undefined {
  const described = describeTarget(node);
  if (described === undefined || (described.role === undefined && isAnonymous(described))) return undefined;
  const probe = { ...described, ...(within === undefined ? {} : { within }), position: { index: 0, of: 1 } };
  const tiers = descriptorTiers(probe);
  const loosest = tiers[tiers.length - 1];
  if (loosest === undefined) return undefined;
  const byPlace = matchesByPlace(loosest);
  const ids = byPlace ? tierMatches(loosest, nodes, within) : matchingIds(probe, nodes).ids;
  if (ids.length < (byPlace ? 1 : 2) || ids.length > MAX_POSITIONED_TWINS) return undefined;
  const index = ids.indexOf(node.ref.id);
  return index === -1 ? undefined : { index, of: ids.length };
}
