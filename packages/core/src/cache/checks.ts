import type { JsonValue } from '../types.ts';
import { isLiteral } from '../agent/derived.ts';
import type { RecordedAction } from './trace.ts';
import { priorScopeLabel, resultScopeLabel, scopeBeforeTap } from '../agent/container-label.ts';
import { redactNode, type NodeRedaction, type RedactedNode } from '../agent/observation.ts';
import { shownText } from '../engine/resolve.ts';
import { isPlainObject } from '../internal/options.ts';
import { normalizeText } from '../internal/text.ts';

export const REPLAY_PREDICATES = ['visible', 'hidden', 'checked', 'unchecked', 'exact', 'contains', 'pattern', 'value', 'count'] as const;
export const MAX_VERIFY_CHECKS = 6;
const fields = new Set(['testId', 'role', 'name', 'text', 'within', 'withinLabel', 'beforeLabel', 'check', 'expected']);

export interface ReplayCheck {
  readonly testId?: string;
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly within?: string;
  readonly withinLabel?: string;
  readonly beforeLabel?: string;
  readonly check: (typeof REPLAY_PREDICATES)[number];
  readonly expected?: string;
}

/** A single numeric slot with literal context. The model cannot supply a regular expression. */
function numericSlot(pattern: string): { prefix: string; suffix: string; positive: boolean } | undefined {
  const [prefix, slot, suffix, extra] = normalizeText(pattern).split(/\{(positive|integer)\}/u);
  if (prefix === undefined || suffix === undefined || extra !== undefined || !/\p{L}/u.test(prefix + suffix)) return undefined;
  if (/[{}]/u.test((prefix + suffix).replace(/\{\{param:[^{}]+\}\}/gu, ''))) return undefined;
  return { prefix, suffix, positive: slot === 'positive' };
}

/** Match the entire label, keeping the units and any surrounding result wording exact. */
export function matchesPattern(expected: string, text: string): boolean {
  const slot = numericSlot(expected);
  const actual = normalizeText(text);
  if (!slot || !actual.startsWith(slot.prefix) || !actual.endsWith(slot.suffix)) return false;
  const number = actual.slice(slot.prefix.length, actual.length - slot.suffix.length);
  return slot.positive ? /^\d+(?:[.,]\d+)?$/u.test(number) && /[1-9]/u.test(number) : /^\d+$/u.test(number);
}

/** An unregistered generated password can be quoted in the verdict as well as in a check. */
export function resemblesCredential(text: string): boolean {
  return text.split(/\s+/u).some((word) =>
    word.length >= 12 && /[0-9]/u.test(word) && /[a-z]/iu.test(word)
    && (/[!#$%&*+?]/u.test(word) || (/\d\D+\d/u.test(word) && /[A-Z]/u.test(word) && /[a-z]/u.test(word) && /^[\w-]+$/u.test(word))),
  );
}

/** Accept only literal checks from the executor or an untrusted cache entry. */
function isCheck(value: unknown): value is ReplayCheck {
  if (!isPlainObject(value)) return false;
  for (const [key, field] of Object.entries(value)) {
    if (!fields.has(key) || typeof field !== 'string' || field.length > 240 || !field.trim()) return false;
    if (field.includes('<secret:')) return false;
    if (key !== 'testId' && key !== 'within' && resemblesCredential(field)) return false;
    for (const char of field) {
      if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return false;
    }
  }
  if (value['withinLabel'] !== undefined && value['within'] === undefined) return false;
  if (value['beforeLabel'] !== undefined && value['withinLabel'] === undefined) return false;
  const { testId, role, name, text, check, expected } = value;
  if ([testId, role, text].filter(Boolean).length !== 1 || (name !== undefined && role === undefined)) return false;
  if (!REPLAY_PREDICATES.some((predicate) => predicate === check)) return false;
  if (check === 'visible' && role !== undefined && name === undefined) return false;
  if (check === 'pattern') return typeof expected === 'string' && numericSlot(expected) !== undefined;
  if (check === 'count') {
    const count = Number(expected);
    return Number.isSafeInteger(count) && count >= 0 && String(count) === expected;
  }
  return (check === 'exact' || check === 'contains' || check === 'value') === (expected !== undefined);
}

/** Never discard an invalid clause and silently weaken the result. */
export function readChecks(value: unknown): readonly ReplayCheck[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VERIFY_CHECKS) return undefined;
  const checks = Array.from<unknown>(value);
  return checks.every(isCheck) ? checks : undefined;
}

export interface RowTap {
  readonly row: RedactedNode;
  readonly id: string;
  readonly path: string | undefined;
}

/** Compare the row at the tap even if a subsequent modal hides it completely. */
export function bindRowChecks(
  checks: readonly ReplayCheck[],
  taps: ReadonlyMap<string, RowTap>,
  redaction: NodeRedaction,
  path: string | undefined,
  after: readonly RedactedNode[],
): readonly ReplayCheck[] | undefined {
  const bound: ReplayCheck[] = [];
  for (const { beforeLabel: _old, ...check } of checks) {
    const tap = check.within && taps.get(check.within);
    const single = check.check !== 'hidden' && check.check !== 'count';
    if (tap && tap.path === path && single && check.withinLabel) {
      const row = redactNode(tap.row, redaction);
      const next = after.find((node) => node.testId === check.within && !node.states?.hidden);
      const result = candidates(check, after)?.[0];
      if (next && result && !candidates(check, [row])) {
        const { withinLabel: _label, ...locator } = check;
        const prior = candidates(locator, [row]);
        if (!prior || prior.length > 1) return undefined;
        const beforeLabel = scopeBeforeTap(row, next, tap.id, prior[0]?.ref.id, result.ref.id);
        if (!beforeLabel) return undefined;
        bound.push({ ...check, beforeLabel });
        continue;
      }
    }
    bound.push(check);
  }
  return bound;
}

/** A missing scope cannot prove that a child disappeared. */
function candidates(check: ReplayCheck, nodes: readonly RedactedNode[], before = false): RedactedNode[] | undefined {
  let scope = nodes;
  let parent: RedactedNode | undefined;
  const exhaustive = check.check === 'hidden' || check.check === 'count';
  if (check.within !== undefined) {
    const parents = nodes.filter((node) => node.testId === check.within && !node.states?.hidden);
    if (parents.length === 0 && !exhaustive) return [];
    if (parents.length !== 1 || (exhaustive && parents[0]?.childrenOutOfView)) return undefined;
    parent = parents[0];
    const descendants = [...(parent?.children ?? [])];
    for (const child of descendants) {
      if (child.children) descendants.push(...child.children);
    }
    scope = descendants;
  }
  if (exhaustive && scope.some((node) => node.childrenOutOfView)) return undefined;
  const matches = scope.filter((node) => {
    if (node.states?.hidden) return false;
    if (check.testId !== undefined) return node.testId === check.testId;
    if (check.text !== undefined) return normalizeText(node.text ?? '') === normalizeText(check.text);
    return node.role === check.role && (check.name === undefined || normalizeText(node.name ?? '') === normalizeText(check.name));
  });
  if (check.withinLabel !== undefined) {
    if (!parent) return undefined;
    const prior = before && ['row', 'listitem', 'article'].includes(parent.role ?? '') ? check.beforeLabel : undefined;
    const same = (label: string | undefined) => label !== undefined && (label === check.withinLabel || label === prior);
    if (same(resultScopeLabel(parent, matches[0]?.ref.id))) return matches;
    if (exhaustive || matches.length || !same(priorScopeLabel(parent))) return undefined;
  }
  return matches;
}

/**
 * Some engines expose a list's text only on its items. Keep their order
 * and compare the whole list so a single surviving item cannot mask extras.
 */
export function resultText(node: RedactedNode): string {
  if (node.states?.hidden || node.states?.secure) return '';
  if (node.text?.trim()) return node.text;
  const contents = node.children?.map(resultText).filter(Boolean).join(' ');
  return contents || shownText(node) || '';
}

/** Text assembled from descendants is unreliable when the engine omitted some of them. */
function incompleteText(node: RedactedNode): boolean {
  if (node.states?.hidden || node.states?.secure || node.text?.trim()) return false;
  return !!node.childrenOutOfView || !!node.children?.some(incompleteText);
}

/** Ambiguity cannot establish a change, even if only one match has the expected state. */
function evaluate(check: ReplayCheck, nodes: readonly RedactedNode[], supporting = false, phase: 'before' | 'after' = 'after'): boolean | undefined {
  const matches = candidates(check, nodes, phase === 'before');
  if (!matches || matches.some((node) => node.states?.secure || (node.inputPurpose && node.inputPurpose !== 'none'))) return undefined;
  if (check.check === 'hidden') return matches.length === 0;
  if (check.check === 'count') return matches.length === Number(check.expected);
  if (matches.length > 1) return undefined;
  const node = matches[0];
  if (!node) return false;
  if (check.check !== 'checked' && check.check !== 'unchecked' && check.check !== 'value' && incompleteText(node)) return undefined;
  switch (check.check) {
    case 'visible':
      // A stable id alone cannot distinguish a success label from an error in the same slot.
      if (check.testId) return supporting || !(resultText(node) || node.value);
      if (!check.name) return true;
      if (node.text?.trim()) return normalizeText(node.text) === normalizeText(check.name);
      // The full accessible name matched. Engines can omit inline text
      // from the children, but extra wording there can contradict the name.
      return normalizeText(check.name).includes(normalizeText(resultText(node)));
    case 'checked':
      return node.states?.checked === true;
    case 'unchecked':
      return node.states?.checked === false;
    case 'value':
      return node.value === check.expected;
    case 'pattern':
      return matchesPattern(check.expected ?? '', resultText(node));
    case 'exact':
    case 'contains': {
      const text = normalizeText(resultText(node));
      const expected = normalizeText(check.expected ?? '');
      return check.check === 'exact' ? text === expected : text.includes(expected);
    }
  }
}

function isInput({ check }: ReplayCheck): boolean {
  return check === 'value' || check === 'checked' || check === 'unchecked';
}

// The file reader and recorder must reject impossible plans before any cached action can run.
export function canVerify(checks: readonly ReplayCheck[], last: RecordedAction | undefined): boolean {
  if (!last || !outcomeChecks(checks).length) return false;
  if (!checks.every(isInput)) return true;
  if (last.name === 'type' || last.name === 'typeText' || last.name === 'select') return checks.some((clause) => clause.check === 'value');
  if (last.name === 'check' || (last.name === 'tap' && ['checkbox', 'radio', 'switch'].includes(last.target.role ?? ''))) {
    return checks.some((clause) => clause.check === 'checked' || clause.check === 'unchecked');
  }
  return false;
}

/** Use the same proof before dispatch and after replay. An input echo
 * cannot prove a separate outcome, and a spinner can empty even a scoped list. */
function outcomeChecks(checks: readonly ReplayCheck[]): readonly ReplayCheck[] {
  const outcomes = checks.filter((check) => !isInput(check));
  if (!outcomes.length) return checks;
  const positive = outcomes.filter(({ check, expected, within }) => check !== 'hidden' && check !== 'contains' && (check !== 'count' || (within && expected !== '0')));
  const specific = positive.filter(({ check, testId }) => check !== 'visible' || !testId);
  return specific.length ? specific : positive;
}

/** A page heading identifies a destination only when the step actually names it. */
export function unrelatedHeading(
  checks: readonly ReplayCheck[],
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  nodes?: readonly RedactedNode[],
): boolean {
  const outcomes = outcomeChecks(checks);
  return outcomes.length > 0 && outcomes.every((check) => {
    if (check.check !== 'visible' && check.check !== 'exact') return false;
    const role = check.role ?? (nodes && candidates(check, nodes)?.[0]?.role);
    const label = check.expected ?? check.name ?? check.text;
    return role === 'heading' && !!label && !isLiteral(label, instruction, params);
  });
}

/** Preflight for outcomes already present before dispatch. */
export function checksHold(checks: readonly ReplayCheck[], nodes: readonly RedactedNode[]): boolean {
  const outcomes = outcomeChecks(checks);
  return outcomes.length > 0 && outcomes.every((check) => evaluate(check, nodes, false, 'before') === true);
}

/** Compare alert contents and multiplicity without relying on revision-local refs. */
export function unexpectedAlert(checks: readonly ReplayCheck[], before: readonly RedactedNode[], after: readonly RedactedNode[], targeted?: RedactedNode): boolean {
  const alerts = (nodes: readonly RedactedNode[]) =>
    nodes.filter((node) => !node.states?.hidden && (node.role === 'alert' || node.role === 'alertdialog'));
  const key = (node: RedactedNode) => JSON.stringify([node.role, node.testId, node.name, resultText(node), node.value]);
  const remaining = new Map<string, number>();
  for (const node of alerts(before)) remaining.set(key(node), (remaining.get(key(node)) ?? 0) + 1);
  const expected = new Set(
    checks
      .filter((check) => check.check === 'exact' || check.check === 'pattern' || (check.check === 'visible' && check.text !== undefined))
      .filter((check) => evaluate(check, after))
      .map((check) => candidates(check, after)?.[0]),
  );
  return alerts(after).some((node) => {
    const count = remaining.get(key(node)) ?? 0;
    remaining.set(key(node), count - 1);
    return count <= 0 && node !== targeted && !expected.has(node);
  });
}

// An assertion describes the current screen, so it needs no before/after transition.
export function assertionHolds(checks: readonly ReplayCheck[], nodes: readonly RedactedNode[]): boolean {
  return checks.length > 0 && checks.every((check) => evaluate(check, nodes) === true);
}

/** A changed input alone cannot prove a separate outcome, such as submitting the form. */
export function checkFailure(
  checks: readonly ReplayCheck[],
  before: readonly RedactedNode[],
  after: readonly RedactedNode[],
  beforeAction: readonly RedactedNode[] = before,
): string | undefined {
  if (checks.length === 0) return 'missing-checks';
  if (unexpectedAlert(checks, beforeAction, after)) return 'unexpected-alert';
  const outcomes = outcomeChecks(checks);
  let fresh = false;
  for (const [index, check] of checks.entries()) {
    const supporting = !outcomes.includes(check);
    if (!evaluate(check, after, supporting)) return `check ${index + 1} (${check.check}) failed`;
    const prior = evaluate(check, before, supporting, 'before');
    const exhaustive = check.check === 'hidden' || check.check === 'count';
    if (prior === undefined && !exhaustive) return 'ambiguous-baseline';
    if (prior === false && !supporting) fresh = true;
  }
  if (outcomes.length === 0) return 'missing-positive-result';
  return fresh ? undefined : 'already-showing';
}
