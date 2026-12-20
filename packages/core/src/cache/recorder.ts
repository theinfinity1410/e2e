/**
 * Step trace recording.
 *
 * Records every grammar action a step commits, capturing a durable target
 * descriptor at commit time — the moment the harness resolved the node — so
 * replay can re-find it against a fresh observation. Recording is
 * defense-in-depth on secrets: callers already hand secret-free input
 * (`typeSecret` contributes only the secret's stable name), and every string
 * that could carry screen content is additionally passed through the run's
 * redactor before it can reach disk.
 *
 * Replay inputs are verbatim or nothing. A value the redactor would alter, or
 * one over the input cap, poisons the trace (`truncated`) instead of being
 * bent to fit: a trimmed URL or half a typed value would replay a different
 * action than the one recorded, and could self-finalize a step on the wrong
 * state. A poisoned trace still documents what happened; it never replays.
 */

import { canVerify, readChecks, resemblesCredential, type ReplayCheck } from './checks.ts';
import { describeAction, type DescribedAction, type PlacedPoint, type RecordableAction } from '../agent/actions.ts';
import type { RedactedNode } from '../agent/observation.ts';
import type { ViewportPoint } from '../engine/surface.ts';
import type { JsonValue } from '../types.ts';
import { isRelocatableDescriptor } from './relocate.ts';
import {
  DESCRIPTOR_FIELDS,
  MAX_TRACE_ACTIONS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  MAX_TRACE_INPUT_CHARS,
  MAX_TRACE_SUMMARY_CHARS,
  isNodeAction,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type RecordedModel,
  type ScrollAction,
  type TraceKeyContext,
  type TracePointEnd,
  type TraceProvenance,
  type TraceTargetDescriptor,
} from './trace.ts';
import { readRecordedModel } from './trace-fields.ts';
import { sha256Hex } from '../internal/ids.ts';
import { toolOutputDigest, type ParamTemplate } from './template.ts';
import { bound, boundIsAmbiguous } from '../internal/text.ts';

const DERIVED_GAP_SUMMARY = 'tool type (run-time value)';

export interface TraceRecorderOptions {
  readonly redact: (text: string) => string;
  readonly redactCut: (text: string) => string;
  readonly maxActions?: number;
  readonly templates?: readonly ParamTemplate[];
}

export type CompletedToolCall = {
  readonly tool: string;
  readonly input: JsonValue;
  readonly output: JsonValue;
};

export class TraceRecorder {
  private readonly actions: RecordedAction[] = [];
  private truncated = false;
  private readonly redact: (text: string) => string;
  private readonly redactCut: (text: string) => string;
  private readonly maxActions: number;
  private readonly templates: readonly ParamTemplate[];

  constructor(options: TraceRecorderOptions) {
    this.redact = options.redact;
    this.redactCut = options.redactCut;
    this.templates = options.templates ?? [];
    this.maxActions = Math.min(options.maxActions ?? MAX_TRACE_ACTIONS, MAX_TRACE_ACTIONS);
  }

  /** A form value can prove typing, but cannot prove a subsequent submission. */
  canVerify(checks: readonly ReplayCheck[]): boolean {
    return this.truncated || this.endsAtGap || canVerify(checks, this.actions.at(-1));
  }

  get recordedCount(): number {
    return this.actions.length;
  }

  /**
   * Whether the recording ends at a gap. Replay always stops at one, so
   * nothing after it is recorded: it would never replay, and a value it
   * could not keep would only mark the trace truncated.
   */
  private get endsAtGap(): boolean {
    return this.actions.at(-1)?.name === 'tool';
  }

  /** Records one committed grammar action. */
  record(action: RecordableAction, path?: string): void {
    if (!this.endsAtGap) {
      const described = describeAction(action, { redact: this.redact, redactCut: this.redactCut });
      if (described.unsafeTarget === true) this.truncated = true;
      const recorded = this.toRecorded(action, described);
      const onPath = this.anchorPath(path);
      this.push(onPath === undefined ? recorded : { ...recorded, onPath });
    }
  }

  recordGap(toolName: string, derived?: DerivedReason): void {
    this.push({ name: 'tool', summary: toolSummary(toolName, this.redact), ...(derived === undefined ? {} : { derived }) });
  }

  recordToolCall(toolName: string, completed?: CompletedToolCall, derived?: DerivedReason): void {
    const outputDigest = completed === undefined ? undefined : toolOutputDigest(completed.output, this.templates);
    if (completed === undefined || outputDigest === undefined) {
      this.recordGap(toolName, derived);
      return;
    }
    this.push({ name: 'callTool', summary: toolSummary(toolName, this.redact), tool: completed.tool, input: completed.input, outputDigest });
  }

  recordDerivedGap(reason: DerivedReason): void {
    this.push({ name: 'tool', summary: DERIVED_GAP_SUMMARY, derived: reason });
  }

  gapFrom(index: number, reason: DerivedReason): void {
    if (this.truncated || index < 0 || index >= this.actions.length) return;
    if (this.actions[index]?.name === 'tool') return;
    this.actions.length = index;
    this.recordDerivedGap(reason);
  }

  finalize(conclusion: {
    readonly executor: { readonly name: string; readonly version?: string };
    readonly recordedFor: TraceProvenance;
    readonly recordedBy?: RecordedModel;
    readonly summary: string;
    readonly startPath?: string;
    readonly endPath?: string;
    readonly verify?: readonly ReplayCheck[];
    /** The key's context as this run derived it; see `ActionTrace.keyedBy`. */
    readonly keyedBy?: TraceKeyContext;
  }): ActionTrace | undefined {
    if (this.actions.length === 0) return undefined;
    const source = conclusion.recordedBy;
    const recordedBy = source === undefined ? undefined : readRecordedModel({ provider: this.redact(source.provider), model: this.redact(source.model) }, MAX_TRACE_DESCRIPTOR_CHARS);
    // A verdict can quote a tool result or a one-time code that the
    // recorder deliberately omitted at a gap.
    const calledTool = this.actions.some((action) => action.name === 'callTool' || action.name === 'tool');
    const omitSummary = calledTool || this.truncated || resemblesCredential(conclusion.summary);
    const summary = omitSummary ? '' : bound(this.redact(conclusion.summary), MAX_TRACE_SUMMARY_CHARS);
    // Locations are replay preconditions, so they follow the input rule: a
    // path the redactor alters carried a secret (a token in a query string),
    // and one too long to keep whole cannot be compared, so either marks the
    // trace non-replayable rather than storing it bent.
    const startPath = this.anchorPath(conclusion.startPath);
    const endPath = this.endsAtGap ? undefined : this.anchorPath(conclusion.endPath);
    // A prefix never reaches the final screen. Its checks could quote the omitted runtime value.
    const prefix = this.truncated || this.endsAtGap;
    const verify = prefix ? [] : readChecks(conclusion.verify);
    if (!verify || !this.canVerify(verify)) return undefined;
    if (verify.some((check) => Object.values(check).some((value) => this.redact(value) !== value))) return undefined;
    return {
      actions: [...this.actions],
      executor: {
        name: conclusion.executor.name,
        ...(conclusion.executor.version === undefined ? {} : { version: conclusion.executor.version }),
      },
      recordedFor: recordedProvenance(conclusion.recordedFor, this.redact),
      ...(recordedBy === undefined ? {} : { recordedBy }),
      summary: summary.trim() === '' ? 'step passed' : summary,
      ...(startPath === undefined ? {} : { startPath }),
      ...(endPath === undefined ? {} : { endPath }),
      verify,
      ...(conclusion.keyedBy === undefined ? {} : { keyedBy: conclusion.keyedBy }),
      ...(this.truncated ? { truncated: true } : {}),
    };
  }

  private anchorPath(value: string | undefined): string | undefined {
    return value === undefined || value === '' ? undefined : this.verbatim(value);
  }

  /**
   * Builds the stored variant for one action. The descriptor and the prose
   * come from `describeAction` — already redacted and bounded, and the same
   * text the live event carried. Stored inputs still go through `verbatim`,
   * whose poisoning marks the trace non-replayable when a value cannot be
   * kept whole.
   */
  private toRecorded(action: RecordableAction, described: DescribedAction): RecordedAction {
    // Oversized scopes already make the trace non-replayable. Keep its diagnostic readable.
    const bounded = (end: TraceTargetDescriptor | undefined) => end?.within && end.within.length > MAX_TRACE_DESCRIPTOR_CHARS
      ? { ...end, within: bound(end.within, MAX_TRACE_DESCRIPTOR_CHARS) } : end;
    const target = bounded(described.target);
    const destination = bounded(described.destination);
    const { summary } = described;
    // A targeted commit whose node yields no descriptor a replay could
    // re-find it by (none at all, or an unnamed twin with no named row to
    // tell it apart) cannot replay; the trace stays honest by poisoning
    // instead of guessing.
    const require = (descriptor: TraceTargetDescriptor | undefined): TraceTargetDescriptor => {
      if (descriptor !== undefined && isRelocatableDescriptor(descriptor)) return descriptor;
      this.truncated = true;
      return descriptor ?? { role: 'unknown' };
    };
    const requireTarget = (): TraceTargetDescriptor => require(target);
    if (isNodeAction(action)) {
      const recorded: RecordedAction = { name: action.name, summary, target: requireTarget() };
      if ('modifiers' in action && action.modifiers !== undefined) return { ...recorded, modifiers: [...action.modifiers] };
      return recorded;
    }
    switch (action.name) {
      case 'check':
        return { name: 'check', summary, target: requireTarget(), checked: action.checked };
      case 'upload':
        return { name: 'upload', summary, target: requireTarget(), paths: action.paths.map((path) => this.verbatim(path)) };
      case 'drag':
        return { name: 'drag', summary, target: requireTarget(), destination: require(destination) };
      case 'back':
        return { name: 'back', summary };
      case 'resize':
        return { name: 'resize', summary, size: { width: action.size.width, height: action.size.height } };
      case 'switchTab':
        return { name: 'switchTab', summary, tab: action.tab };
      case 'closeTab':
        return { name: 'closeTab', summary, tab: action.tab };
      case 'type':
        return { name: 'type', summary, target: requireTarget(), value: this.verbatim(action.value) };
      case 'typeSecret':
        return { name: 'typeSecret', summary, target: requireTarget(), secret: action.secret };
      case 'press':
        return { name: 'press', summary, target: requireTarget(), key: this.verbatim(action.key) };
      case 'select':
        return { name: 'select', summary, target: requireTarget(), value: this.verbatim(action.value) };
      case 'scroll':
        return {
          name: 'scroll',
          summary,
          direction: action.direction,
          ...(target === undefined ? {} : { target }),
          ...(action.spans === undefined ? {} : { spans: fraction(action.spans) }),
        };
      case 'scrollUntil':
        return {
          name: 'scrollUntil',
          summary,
          text: this.verbatim(action.text),
          direction: action.direction,
          ...(target === undefined ? {} : { target }),
          ...(action.spans === undefined ? {} : { spans: fraction(action.spans) }),
        };
      case 'navigate':
        return { name: 'navigate', summary, url: this.verbatim(action.url) };
      case 'typeText':
        return { name: 'typeText', summary, value: this.verbatim(action.value), replace: action.replace };
      case 'pressKey':
        return { name: 'pressKey', summary, key: this.verbatim(action.key) };
      case 'dismissKeyboard':
        return { name: 'dismissKeyboard', summary };
      case 'tapAt':
      case 'hoverAt': {
        const within = withinOf(target, action.under, action.point);
        return {
          name: action.name,
          summary,
          point: action.point,
          viewport: { width: action.viewport.width, height: action.viewport.height },
          ...(within === undefined ? {} : { within }),
        };
      }
      case 'swipeAt': {
        const within = withinOf(target, action.from.under, action.from.point);
        return {
          name: 'swipeAt',
          summary,
          from: { point: action.from.point, ...(within === undefined ? {} : { within }) },
          to: { point: action.to.point },
          viewport: { width: action.viewport.width, height: action.viewport.height },
        };
      }
      case 'dragAt': {
        const end = (descriptor: TraceTargetDescriptor | undefined, placed: PlacedPoint): TracePointEnd => {
          const within = withinOf(descriptor, placed.under, placed.point);
          return { point: placed.point, ...(within === undefined ? {} : { within }) };
        };
        return {
          name: 'dragAt',
          summary,
          from: end(target, action.from),
          to: end(destination, action.to),
          viewport: { width: action.viewport.width, height: action.viewport.height },
        };
      }
    }
  }

  private verbatim(value: string): string {
    const redacted = this.redact(value);
    if (redacted === value && value.length <= MAX_TRACE_INPUT_CHARS) return value;
    this.truncated = true;
    return bound(redacted, MAX_TRACE_INPUT_CHARS);
  }

  private push(action: RecordedAction): void {
    if (this.endsAtGap) return;
    const last = this.actions[this.actions.length - 1];
    if (action.name === 'scroll' && last?.name === 'scroll' && sameScroll(last, action)) {
      const { spans: previous, ...rest } = last;
      const spans = previous === undefined || action.spans === undefined ? undefined : Math.min(previous, action.spans);
      this.actions[this.actions.length - 1] = { ...rest, times: (last.times ?? 1) + 1, ...(spans === undefined ? {} : { spans }) };
      return;
    }
    const steps = this.actions.filter((recorded) => recorded.name !== 'callTool').length;
    if (this.actions.length >= MAX_TRACE_ACTIONS || (action.name !== 'callTool' && steps >= this.maxActions)) {
      this.truncated = true;
      return;
    }
    this.actions.push(action);
  }
}

function toolSummary(toolName: string, redact: (text: string) => string): string {
  return bound(`tool ${redact(toolName)}`, MAX_TRACE_SUMMARY_CHARS);
}

function withinOf(
  target: TraceTargetDescriptor | undefined,
  under: RedactedNode | undefined,
  point: ViewportPoint,
): TracePointEnd['within'] {
  const box = under?.rect;
  if (target === undefined || !isRelocatableDescriptor(target)) return undefined;
  if (box === undefined || box.width <= 0 || box.height <= 0) return undefined;
  return { target, fx: fraction((point.x - box.x) / box.width), fy: fraction((point.y - box.y) / box.height) };
}

function fraction(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
}

function sameScroll(a: ScrollAction, b: ScrollAction): boolean {
  return a.onPath === b.onPath && a.direction === b.direction && sameTarget(a.target, b.target);
}

function sameTarget(a: TraceTargetDescriptor | undefined, b: TraceTargetDescriptor | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    DESCRIPTOR_FIELDS.every((field) => a[field] === b[field]) &&
    a.position?.index === b.position?.index &&
    a.position?.of === b.position?.of &&
    a.twinsWithoutTestId === b.twinsWithoutTestId &&
    a.countedOnEarlierLook === b.countedOnEarlierLook
  );
}

export function recordedProvenance(provenance: TraceProvenance, redact: (text: string) => string): TraceProvenance {
  const testId = redact(provenance.testId);
  const targetId = redact(provenance.targetId);
  const agent = provenance.agent === undefined ? undefined : redact(provenance.agent);
  const actor = provenance.actor === undefined ? undefined : redact(provenance.actor);
  const ambiguous = [testId, targetId, agent ?? '', actor ?? ''].some((text) => boundIsAmbiguous(text, MAX_TRACE_DESCRIPTOR_CHARS));
  return {
    testId: bound(testId, MAX_TRACE_DESCRIPTOR_CHARS),
    targetId: bound(targetId, MAX_TRACE_DESCRIPTOR_CHARS),
    instructionDigest: provenance.instructionDigest,
    ...(provenance.paramsDigest === undefined ? {} : { paramsDigest: provenance.paramsDigest }),
    ...(provenance.callIndex === undefined ? {} : { callIndex: provenance.callIndex }),
    ...(agent === undefined ? {} : { agent: bound(agent, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(actor === undefined ? {} : { actor: bound(actor, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(ambiguous ? { identityDigest: sha256Hex(JSON.stringify([testId, targetId, agent ?? null, ...(actor === undefined ? [] : [actor])])) } : {}),
  };
}
