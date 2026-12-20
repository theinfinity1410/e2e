import { fieldsEqual, isIdTarget, hasTwinsWithoutTestId, isRelocatableDescriptor, MAIN_LIST_SHARE, matchedTierRank, relocateDescriptor, relocationGroupCounter, type RelocationFailure, type RelocationResult } from '../cache/relocate.ts';
import type { CompletedToolCall } from '../cache/recorder.ts';
import { toolOutputDigest, type ParamTemplate } from '../cache/template.ts';
import {
  isNodeAction,
  isTapActionName,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type TracePointEnd,
  type TraceTargetDescriptor,
  type TraceViewport,
} from '../cache/trace.ts';
import type { SemanticNode, ViewportPoint } from '../engine/surface.ts';
import type { RedactedNode } from './observation.ts';
import { hasCause } from '../internal/errors.ts';
import { clampToViewport, containsPoint, type Box } from '../internal/geometry.ts';
import { Deadline, isOperationTimeout, POLL_INTERVAL_MS, sleep, withScopedBudget } from '../internal/time.ts';
import type { JsonValue, ScrollDirection } from '../types.ts';
import { describeTarget } from './actions.ts';
import {
  isRuntimeHardStop,
  type ExecutorActions,
  type ExecutorTarget,
  type ReplayHandOffReason,
} from './executor.ts';
import type { SettleClock } from './observation.ts';
import { SETTLE_AFTER, type SettleMode } from './settle-policy.ts';

/**
 * Backoff between looks at the screen while it settles; the last delay
 * repeats until `RETRY_TIMEOUT_MS`. Capped at half a second: a capture costs
 * far less than that, and a tail of seconds read a debounced search or a
 * slow fetch seconds after it had rendered.
 */
const RETRY_DELAYS_MS = [100, 200, 300, 400, 500] as const;

const RETRY_TIMEOUT_MS = 15_000;

export type ObservedNodes = ReadonlyMap<string, RedactedNode>;

export type ObservedScreen = {
  readonly viewport: TraceViewport;
  readonly path?: string;
} & (
  | { readonly kind: 'semantic'; readonly nodes: ObservedNodes }
  | { readonly kind: 'pixels' }
);

/** The only capture variant that can establish trace targets or checks. */
export type SemanticScreen = Extract<ObservedScreen, { kind: 'semantic' }>;

export interface ReplayToolCall {
  readonly name: string;
  readonly input: JsonValue;
}

export type ReplayToolResult =
  | { readonly status: 'ok'; readonly output: JsonValue }
  | { readonly status: 'gap' | 'failed'; readonly why: string };

// A screen observed during relocation can disqualify the next action, even on a retry.
export class ReplayGuardError extends Error {
  readonly reason: 'end-mismatch' | 'target-not-found' | 'action-failed';

  constructor(message: string, reason: ReplayGuardError['reason'] = 'end-mismatch') {
    super(message);
    this.reason = reason;
  }
}

/** What the replay engine needs from the dispatch, and nothing more. */
export interface ReplayHost {
  readonly traceEligible: boolean;
  /**
   * One capture, settled as far as `mode` asks: the dispatch's own, so a
   * replayed action never lands on a screen still reacting to the previous
   * one, and the pacing can never drift from the executor-facing observe.
   */
  observe(mode: SettleMode, target?: TraceTargetDescriptor, clock?: SettleClock): Promise<ObservedScreen>;
  /**
   * Waits for the screen to settle as `mode` asks before a project tool
   * runs. Not one of the screens the replay saw on its way to the end
   * state: the end check measures its evidence from those.
   */
  readonly settle: (mode: SettleMode) => Promise<void>;
  readonly actions: ExecutorActions;
  readonly callTool: (call: ReplayToolCall) => Promise<ReplayToolResult>;
  readonly commitReplayedTool: (call: CompletedToolCall) => void;
  readonly signal: AbortSignal;
  remainingMs(): number;
}

type ScreenHost = Pick<ReplayHost, 'traceEligible' | 'observe' | 'signal' | 'remainingMs'>;

export interface ReplayOutcome {
  readonly completed: boolean;
  readonly executed: number;
  readonly total: number;
  readonly summaries: readonly string[];
  readonly toolOutputs: ReadonlyMap<number, JsonValue>;
  readonly stopReason?: ReplayHandOffReason;
  readonly uncertainAction?: string;
  readonly derived?: DerivedReason;
  readonly toolStop?: { readonly tool: string; readonly kind: 'changed' | 'threw' | 'uncacheable' };
  readonly stoppedAt?: ReplayStop;
}

export interface ReplayStop {
  readonly index: number;
  readonly summary: string;
  readonly why?: string;
}

interface ScrolledList {
  readonly descriptor: TraceTargetDescriptor;
  readonly spans?: number;
}

type PlannedCall =
  | { readonly kind: 'gap'; readonly derived?: DerivedReason }
  | {
      readonly kind: 'targeted';
      readonly descriptor: TraceTargetDescriptor;
      readonly invoke: (target: ExecutorTarget) => Promise<void>;
    }
  | { readonly kind: 'free'; readonly invoke: () => Promise<void> }
  | {
      readonly kind: 'scroll';
      readonly direction: ScrollDirection;
      readonly times: number;
      readonly list?: ScrolledList;
    }
  | { readonly kind: 'drag'; readonly source: TraceTargetDescriptor; readonly destination: TraceTargetDescriptor }
  | { readonly kind: 'scrollUntil'; readonly text: string; readonly direction: ScrollDirection; readonly list?: ScrolledList }
  | { readonly kind: 'point'; readonly end: PointEnd; readonly viewport: TraceViewport; readonly invoke: PointInvoke }
  | { readonly kind: 'pointSwipe'; readonly from: PointEnd; readonly to: ViewportPoint; readonly viewport: TraceViewport }
  | { readonly kind: 'pointDrag'; readonly from: PointEnd; readonly to: PointEnd; readonly viewport: TraceViewport };

type PointInvoke = (point: ViewportPoint) => Promise<unknown>;

interface PointEnd {
  readonly point: ViewportPoint;
  readonly within?: { readonly descriptor: TraceTargetDescriptor; readonly fx: number; readonly fy: number };
}

function pointEnd({ point, within }: TracePointEnd): PointEnd {
  return within === undefined || !isRelocatableDescriptor(within.target)
    ? { point }
    : { point, within: { descriptor: within.target, fx: within.fx, fy: within.fy } };
}

function planCall(action: Exclude<RecordedAction, { readonly name: 'callTool' }>, actions: ExecutorActions): PlannedCall {
  if (isNodeAction(action)) {
    const { name, modifiers } = action;
    return {
      kind: 'targeted',
      descriptor: action.target,
      invoke: (t) => (isTapActionName(name) && modifiers !== undefined ? actions[name](t, { modifiers }) : actions[name](t)),
    };
  }
  switch (action.name) {
    case 'tool':
      return { kind: 'gap', ...(action.derived === undefined ? {} : { derived: action.derived }) };
    case 'check':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.check(t, action.checked) };
    case 'upload':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.upload(t, action.paths) };
    case 'drag':
      return { kind: 'drag', source: action.target, destination: action.destination };
    case 'back':
      return { kind: 'free', invoke: () => actions.back() };
    case 'resize':
      return { kind: 'free', invoke: () => actions.resize(action.size) };
    case 'switchTab':
      return { kind: 'free', invoke: () => actions.switchTab(action.tab + 1) };
    case 'closeTab':
      return { kind: 'free', invoke: () => actions.closeTab(action.tab + 1) };
    case 'type':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.type(t, action.value),
      };
    case 'typeSecret':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.typeSecret(t, action.secret),
      };
    case 'press':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.press(t, action.key),
      };
    case 'select':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.select(t, action.value),
      };
    case 'scroll':
      return {
        kind: 'scroll',
        direction: action.direction,
        times: action.times ?? 1,
        ...(action.target === undefined
          ? {}
          : { list: { descriptor: action.target, ...(action.spans === undefined ? {} : { spans: action.spans }) } }),
      };
    case 'scrollUntil':
      return {
        kind: 'scrollUntil',
        text: action.text,
        direction: action.direction,
        ...(action.target === undefined
          ? {}
          : { list: { descriptor: action.target, ...(action.spans === undefined ? {} : { spans: action.spans }) } }),
      };
    case 'navigate':
      return { kind: 'free', invoke: () => actions.navigate(action.url) };
    case 'typeText':
      return { kind: 'free', invoke: () => actions.typeText(action.value, { replace: action.replace }) };
    case 'pressKey':
      return { kind: 'free', invoke: () => actions.pressKey(action.key) };
    case 'dismissKeyboard':
      return { kind: 'free', invoke: () => actions.dismissKeyboard() };
    case 'tapAt':
    case 'hoverAt':
      return {
        kind: 'point',
        end: pointEnd(action),
        viewport: action.viewport,
        invoke: (point) => actions[action.name](point),
      };
    case 'swipeAt':
      return { kind: 'pointSwipe', from: pointEnd(action.from), to: action.to.point, viewport: action.viewport };
    case 'dragAt':
      return {
        kind: 'pointDrag',
        from: pointEnd(action.from),
        to: pointEnd(action.to),
        viewport: action.viewport,
      };
  }
}

export interface ReplayOptions {
  readonly initial?: SemanticScreen;
  /** The step's `unique()` values, which a recorded tool output digest holds as placeholders (`toolOutputDigest`). */
  readonly templates?: readonly ParamTemplate[];
}

export async function replayTrace(
  host: ReplayHost,
  trace: ActionTrace,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const summaries: string[] = [];
  const toolOutputs = new Map<number, JsonValue>();
  const total = trace.actions.length;
  let current: ReplayStop | undefined;
  const stop = (stopReason: ReplayHandOffReason, partial?: string, why?: string): ReplayOutcome => {
    const stoppedAt = current === undefined ? undefined : { ...current, ...(why === undefined ? {} : { why }) };
    if (partial !== undefined) summaries.push(partial);
    return { completed: false, executed: summaries.length, total, summaries, toolOutputs, stopReason, ...(stoppedAt === undefined ? {} : { stoppedAt }) };
  };

  let previous: RecordedAction | undefined;
  let initial = options.initial;
  for (const [position, action] of trace.actions.entries()) {
    current = { index: position + 1, summary: action.summary };
    if (!host.traceEligible) return stop('action-failed');
    if (action.name === 'callTool') {
      if (previous !== undefined && previous === trace.actions[position - 1]) {
        try {
          const mode = SETTLE_AFTER[previous.name].look;
          await host.settle(mode);
        } catch (cause) {
          if (cause instanceof ReplayGuardError) return stop(cause.reason, undefined, cause.message);
          if (isReplayFatal(cause, host.signal)) throw cause;
          return stop('action-failed', undefined, firstLine(cause));
        }
        if (!host.traceEligible) return stop('action-failed');
      }
      initial = undefined;
      let result: ReplayToolResult;
      try {
        result = await host.callTool({ name: action.tool, input: action.input });
      } catch (cause) {
        if (isReplayFatal(cause, host.signal)) throw cause;
        return { ...stop('gap', undefined, 'tool threw'), toolStop: { tool: action.tool, kind: 'threw' } };
      }
      if (result.status !== 'ok') {
        return result.status === 'gap'
          ? { ...stop('gap', undefined, result.why), toolStop: { tool: action.tool, kind: 'uncacheable' } }
          : stop('action-failed', undefined, result.why);
      }
      const outputDigest = toolOutputDigest(result.output, options.templates ?? []);
      if (outputDigest === undefined) return { ...stop('gap', undefined, 'tool output cannot be cached'), toolStop: { tool: action.tool, kind: 'uncacheable' } };
      host.commitReplayedTool({ tool: action.tool, input: action.input, output: result.output });
      toolOutputs.set(position, result.output);
      if (outputDigest !== action.outputDigest) return { ...stop('gap', action.summary, 'tool output changed'), toolStop: { tool: action.tool, kind: 'changed' } };
      summaries.push(action.summary);
      continue;
    }
    // A step may start on a new record each run. Returning to it must land on this run's record.
    const onPath = position > 0 && action.onPath !== undefined && action.onPath === trace.startPath ? options.initial?.path ?? action.onPath : action.onPath;
    const look = { ...lookBeforeAction(previous, initial), onPath };
    const planned = planCall(action, host.actions);
    if (planned.kind === 'gap') {
      return { ...stop('gap'), ...(planned.derived === undefined ? {} : { derived: planned.derived }) };
    }
    let repeated = 0;
    const partial = (): string | undefined =>
      repeated === 0 || planned.kind !== 'scroll' ? undefined : `${action.summary} (${String(repeated)} of ${String(planned.times)} repeats)`;
    try {
      // Relocation normally checks the next screen. A key can resubmit,
      // and scrolling can hide the result before the next relocation.
      const unscoped = planned.kind === 'free' ||
        ((planned.kind === 'scroll' || planned.kind === 'scrollUntil') && !planned.list);
      if (unscoped && (position > 0 || onPath !== undefined)) await checkBeforeDispatch(host, look);
      switch (planned.kind) {
        case 'targeted': {
          const relocated = await relocate(host, planned.descriptor, look);
          if (relocated.kind === 'failed') return stop(relocated.failure);
          await planned.invoke(new ReplayTarget(planned.descriptor, relocated));
          break;
        }
        case 'free':
          await planned.invoke();
          break;
        case 'scroll': {
          let list = planned.list;
          for (let index = 0; index < planned.times; index += 1) {
            const repeat = index === 0 ? look : { ...HELD_STILL, onPath };
            if (list === undefined && index > 0) await checkBeforeDispatch(host, repeat);
            const scrolled = await scrollOnce(host, planned.direction, list, repeat);
            if (scrolled.kind === 'failed') return stop(scrolled.failure, partial());
            if (scrolled.kind === 'viewport') list = undefined;
            repeated += 1;
          }
          break;
        }
        case 'scrollUntil': {
          if (planned.list === undefined) {
            await host.actions.scrollUntil(planned.text, planned.direction);
            break;
          }
          const relocated = await relocate(host, planned.list.descriptor, look);
          if (relocated.kind === 'found') await host.actions.scrollUntil(planned.text, planned.direction, new ReplayTarget(planned.list.descriptor, relocated));
          else if ((planned.list.spans ?? 0) >= MAIN_LIST_SHARE) await host.actions.scrollUntil(planned.text, planned.direction);
          else return stop(relocated.failure);
          break;
        }
        case 'drag': {
          const ends = await relocateEnds(host, planned.source, planned.destination, look);
          const [from, to] = ends?.ends ?? [];
          if (from?.kind !== 'found' || to?.kind !== 'found') return stop(endsFailure(ends));
          await host.actions.drag(new ReplayTarget(planned.source, from), new ReplayTarget(planned.destination, to));
          break;
        }
        case 'point': {
          const placed = await placePoint(host, planned.end, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          await planned.invoke(placed.point);
          break;
        }
        case 'pointDrag': {
          const placed = await placePoints(host, planned.from, planned.to, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          await host.actions.dragAt(placed.from, placed.to);
          break;
        }
        case 'pointSwipe': {
          const placed = await placePoint(host, planned.from, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          const start = planned.from.point;
          await host.actions.swipeAt(placed.point, { x: planned.to.x + placed.point.x - start.x, y: planned.to.y + placed.point.y - start.y });
          break;
        }
      }
    } catch (cause) {
      if (cause instanceof ReplayGuardError) return stop(cause.reason, partial(), cause.message);
      if (isReplayFatal(cause, host.signal)) throw cause;
      if (isUncertainCommit(cause)) {
        return { ...stop('action-uncertain', partial()), uncertainAction: action.summary };
      }
      return stop('action-failed', partial(), firstLine(cause));
    }
    summaries.push(action.summary);
    previous = action;
  }
  return { completed: true, executed: summaries.length, total, summaries, toolOutputs };
}

/** Wait for navigation and the result together, within the assertion and step budgets. */
export async function verifyEndState(
  host: ScreenHost,
  holds: (screen: SemanticScreen) => boolean | 'reject',
  timeoutMs: number,
  settle = false,
  strict = false,
): Promise<boolean> {
  const remaining = host.remainingMs();
  // Leave room for a live judgment even on a short step. Strict replay never hands off.
  const reserve = strict ? 0 : Math.min(20_000, Math.floor(remaining / 2));
  const deadline = new Deadline(Math.min(timeoutMs, remaining - reserve));
  try {
    while (!deadline.expired()) {
      const present = await pollSettled(host, (screen) => holds(screen) || undefined, { kind: 'capture', settle: 'raw' }, deadline);
      if (present !== true || !host.traceEligible || deadline.expired()) return false;
      if (!settle) return true;
      const settled = await captureBefore(host, 'held-still', deadline);
      if (settled?.kind !== 'semantic' || !host.traceEligible) return false;
      const result = holds(settled);
      if (result !== false) return result === true;
      await sleep(Math.min(deadline.remaining(), RETRY_DELAYS_MS[0]), host.signal);
    }
    return false;
  } catch (cause) {
    if (isReplayFatal(cause, host.signal)) throw cause;
    return false;
  }
}

/**
 * Relocates one descriptor against the settling screen, looking again while
 * `retryable` says the failure may pass. A caller that needs more of the
 * node than its id says so in `usable` (a point needs a place in the node's
 * box, `placePoint`): a node listed before it is usable is still loading.
 */
async function relocate(
  host: ReplayHost,
  descriptor: TraceTargetDescriptor,
  look: Look,
  usable: (found: Found) => boolean = () => true,
): Promise<Relocated> {
  let last: Relocated = { kind: 'failed', failure: 'target-not-found' };
  let refused = false;
  let waitingForBox = false;
  let held: number | undefined;
  const settled = await pollSettled(host, (screen): Relocated | undefined => {
    const rank = matchedTierRank(descriptor, screen.nodes);
    const result = heldToTier(relocateDescriptor(descriptor, screen.nodes), held, rank);
    held = strongerTier(held, rank);
    if (result.kind === 'failed') {
      refused ||= result.failure === 'target-ambiguous' && result.twinLeft === true;
      if (waitingForBox && !refused && result.failure === 'target-ambiguous') {
        last = result;
        return descriptor.position === undefined ? last : undefined;
      }
      const failed = refused && result.failure === 'target-ambiguous' ? { ...result, twinLeft: true as const } : result;
      if (failed.failure === 'target-ambiguous') last = { ...failed, screen };
      else if (!refused) last = failed;
      return retryable(failed, descriptor) ? undefined : last;
    }
    const node = screen.nodes.get(result.id);
    const found = node === undefined ? undefined : { ...result, node, screen, rank };
    if (found !== undefined && usable(found)) return found;
    waitingForBox ||= found !== undefined;
    if (!refused) last = { kind: 'failed', failure: 'target-not-found' };
    return undefined;
  }, look, undefined, descriptor);
  return settled ?? last;
}

interface Ends {
  readonly screen: SemanticScreen;
  readonly ends: readonly [Relocated | undefined, Relocated | undefined];
  readonly refused: boolean;
}

async function relocateEnds(
  host: ReplayHost,
  source: TraceTargetDescriptor | undefined,
  destination: TraceTargetDescriptor | undefined,
  look: Look,
  places?: { readonly source: (relocated: Relocated) => boolean; readonly destination: (relocated: Relocated) => boolean },
): Promise<Ends | undefined> {
  const refused = new Set<TraceTargetDescriptor>();
  let latest: Ends | undefined;
  const guardSource = pointGroupGuard(source, places?.source);
  const guardDestination = pointGroupGuard(destination, places?.destination);
  const waitingForBox = new Set<TraceTargetDescriptor>();
  const held = new Map<TraceTargetDescriptor, number>();
  const judge = (descriptor: TraceTargetDescriptor, screen: SemanticScreen): { readonly relocated: Relocated; readonly wait: boolean } => {
    const rank = matchedTierRank(descriptor, screen.nodes);
    const result = heldToTier(relocateDescriptor(descriptor, screen.nodes), held.get(descriptor), rank);
    const strongest = strongerTier(held.get(descriptor), rank);
    if (strongest !== undefined) held.set(descriptor, strongest);
    if (result.kind === 'found') {
      const node = screen.nodes.get(result.id);
      if (node === undefined) return { relocated: { kind: 'failed', failure: 'target-not-found' }, wait: true };
      return { relocated: { ...result, node, screen, rank }, wait: false };
    }
    if (result.failure === 'target-ambiguous' && result.twinLeft === true) refused.add(descriptor);
    if (result.failure === 'target-ambiguous' && !refused.has(descriptor) && waitingForBox.has(descriptor)) {
      return { relocated: result, wait: descriptor.position !== undefined };
    }
    const marked = refused.has(descriptor) && result.failure === 'target-ambiguous' ? { ...result, twinLeft: true as const } : result;
    return { relocated: marked.failure === 'target-ambiguous' ? { ...marked, screen } : marked, wait: retryable(marked, descriptor) };
  };
  const unplaced = (judged: ReturnType<typeof judge> | undefined, placed: ((relocated: Relocated) => boolean) | undefined) =>
    placed !== undefined && judged?.relocated.kind === 'found' && !placed(judged.relocated);
  const settled = await pollSettled<Ends>(host, (screen) => {
    const listedSource = source === undefined ? undefined : judge(source, screen);
    const listedDestination = destination === undefined ? undefined : judge(destination, screen);
    const from = unplaced(listedSource, places?.source) ? STILL_LOADING : listedSource;
    const to = unplaced(listedDestination, places?.destination) ? STILL_LOADING : listedDestination;
    if (source !== undefined && from === STILL_LOADING) waitingForBox.add(source);
    if (destination !== undefined && to === STILL_LOADING) waitingForBox.add(destination);
    const destinationLostIdentity = destination !== undefined && destination.position === undefined
      && waitingForBox.has(destination) && !refused.has(destination)
      && to?.relocated.kind === 'failed' && to.relocated.failure === 'target-ambiguous';
    const destinationUnsettled = from === STILL_LOADING && to !== undefined && !to.wait
      && to.relocated.kind === 'failed' && places?.destination(to.relocated) !== true;
    const waitingForDestination = from?.relocated.kind === 'failed' && to?.wait === true
      && places?.source(from.relocated) === true && !places.destination(to.relocated);
    const wait = from?.relocated.kind === 'failed' ? from.wait || waitingForDestination : to?.wait === true;
    if (destinationLostIdentity || destinationUnsettled
      || guardSource(screen, from?.relocated, from === STILL_LOADING, wait)
      || guardDestination(screen, to?.relocated, to === STILL_LOADING, wait)) {
      return { screen, ends: [undefined, undefined], refused: true };
    }
    const unresolved = (descriptor: TraceTargetDescriptor | undefined, judged: typeof from) =>
      descriptor !== undefined && refused.has(descriptor) && judged?.relocated.kind === 'failed';
    latest = { screen, ends: [from?.relocated, to?.relocated], refused: unresolved(source, from) || unresolved(destination, to) };
    return wait ? undefined : latest;
  }, look);
  return settled ?? latest;
}

function pointGroupGuard(descriptor: TraceTargetDescriptor | undefined, places: ((relocated: Relocated) => boolean) | undefined) {
  let countGroup: ReturnType<typeof relocationGroupCounter>;
  let previousCount = 0;
  let startedAlone = false;
  return (screen: SemanticScreen, end: Relocated | undefined, unplaced: boolean, waiting: boolean): boolean => {
    const placeable = (node: RedactedNode | undefined): boolean => {
      const box = visibleBox(node);
      if (box === undefined) return false;
      const first = { x: Math.ceil(box.x), y: Math.ceil(box.y) };
      return containsPoint(box, clampToViewport(first, screen.viewport));
    };
    if (countGroup === undefined) {
      if (!waiting || descriptor === undefined || descriptor.position !== undefined) return false;
      const picked = end?.kind === 'found' || (end?.kind === 'failed' && end.failure === 'target-ambiguous');
      if (!picked || !places?.(end)) return false;
      countGroup = relocationGroupCounter(descriptor, screen.nodes);
      if (countGroup === undefined) return false;
      startedAlone = end?.kind === 'found';
      previousCount = countGroup(screen.nodes, placeable);
      return false;
    }
    if (startedAlone) return end?.kind === 'failed' && end.failure === 'target-ambiguous' && end.twinLeft !== true;
    const count = countGroup(screen.nodes, placeable);
    const lost = unplaced || count !== previousCount;
    previousCount = count;
    return lost;
  };
}

const STILL_LOADING = { relocated: { kind: 'failed', failure: 'target-not-found' }, wait: true } as const;

function heldToTier(result: RelocationResult, held: number | undefined, rank: number | undefined): RelocationResult {
  if (held === undefined || rank === undefined || rank <= held) return result;
  if (result.kind === 'found') return { kind: 'failed', failure: 'target-ambiguous', candidates: [result.id], twinLeft: true };
  return result.failure === 'target-ambiguous' ? { ...result, twinLeft: true } : result;
}

function strongerTier(held: number | undefined, rank: number | undefined): number | undefined {
  if (rank === undefined) return held;
  return held === undefined ? rank : Math.min(held, rank);
}

function endsFailure(ends: Ends | undefined): RelocationFailure {
  if (ends?.refused === true) return 'target-ambiguous';
  const failed = ends?.ends.find((end) => end?.kind === 'failed');
  return failed?.kind === 'failed' ? failed.failure : 'target-not-found';
}

function retryable(result: Extract<RelocationResult, { kind: 'failed' }>, descriptor: TraceTargetDescriptor): boolean {
  if (result.failure === 'target-not-found') return true;
  return result.twinLeft === true || descriptor.position !== undefined;
}

type Found = Extract<RelocationResult, { kind: 'found' }> & {
  readonly node: RedactedNode;
  readonly screen: SemanticScreen;
  readonly rank: number | undefined;
};

export class ReplayTarget implements ExecutorTarget {
  readonly id: string;
  readonly #descriptor: TraceTargetDescriptor;
  readonly #original: ObservedNodes;
  #held: number | undefined;
  #observed: TraceTargetDescriptor | undefined;
  #twinned: boolean;

  constructor(descriptor: TraceTargetDescriptor, found: Found) {
    this.id = found.id;
    this.#descriptor = descriptor;
    this.#original = found.screen.nodes;
    this.#held = found.rank;
    this.#observed = describeTarget(found.node);
    this.#twinned = hasTwinsWithoutTestId(found.node, undefined, found.screen.nodes);
  }

  get actionLabelPattern(): string | undefined {
    return this.#descriptor.actionLabelPattern;
  }

  matches(node: RedactedNode, nodes: ObservedNodes): boolean {
    if (nodes === this.#original) return node.ref.id === this.id;
    const rank = matchedTierRank(this.#descriptor, nodes);
    const result = heldToTier(relocateDescriptor(this.#descriptor, nodes), this.#held, rank);
    this.#held = strongerTier(this.#held, rank);
    if (result.kind !== 'found' || result.id !== node.ref.id) return false;
    const observed = this.#observed;
    const candidate = describeTarget(node);
    if (observed === undefined || candidate === undefined) return false;
    if (!fieldsEqual(observed, candidate, ['role', 'placeholder', 'inputPurpose'])) return false;
    if (!this.actionLabelPattern && observed.name !== candidate.name) return false;
    if (observed.name === undefined && observed.testId === undefined && !fieldsEqual(observed, candidate, ['text'])) return false;
    if (observed.testId !== undefined && candidate.testId !== observed.testId) {
      const same = relocateDescriptor({ ...observed, ...(this.#twinned ? { twinsWithoutTestId: true } : {}) }, nodes);
      if (same.kind !== 'found' || same.id !== node.ref.id) return false;
    }
    this.#observed = candidate;
    this.#twinned ||= hasTwinsWithoutTestId(node, undefined, nodes);
    return true;
  }
}

type Relocated =
  | Found
  | Extract<RelocationResult, { failure: 'target-not-found' }>
  | (Extract<RelocationResult, { failure: 'target-ambiguous' }> & { readonly screen?: SemanticScreen });

async function placePoint(
  host: ReplayHost,
  end: PointEnd,
  viewport: TraceViewport,
  look: Look,
): Promise<
  | { readonly kind: 'placed'; readonly point: ViewportPoint }
  | { readonly kind: 'failed'; readonly failure: ReplayHandOffReason; readonly why?: string }
> {
  if (end.within === undefined) {
    const screen = await checkBeforeDispatch(host, look);
    if (screen.viewport.width !== viewport.width || screen.viewport.height !== viewport.height) {
      return {
        kind: 'failed',
        failure: 'viewport-changed',
        why: `recorded at ${viewport.width}x${viewport.height}, the screen is ${screen.viewport.width}x${screen.viewport.height}`,
      };
    }
    return { kind: 'placed', point: end.point };
  }
  const planned = { ...end.within, point: end.point, viewport };
  const relocated = await relocate(host, end.within.descriptor, look, (found) => placeWithin(found, planned) !== undefined);
  const at = placeWithin(relocated, planned);
  if (at === undefined) return { kind: 'failed', failure: relocated.kind === 'failed' ? relocated.failure : 'target-not-found' };
  return { kind: 'placed', point: at };
}

async function placePoints(
  host: ReplayHost,
  from: PointEnd,
  to: PointEnd,
  viewport: TraceViewport,
  look: Look,
): Promise<
  | { readonly kind: 'placed'; readonly from: ViewportPoint; readonly to: ViewportPoint }
  | { readonly kind: 'failed'; readonly failure: ReplayHandOffReason; readonly why?: string }
> {
  const place = (end: PointEnd, relocated: Relocated | undefined): ViewportPoint | undefined =>
    end.within === undefined || relocated === undefined ? undefined : placeWithin(relocated, { ...end.within, point: end.point, viewport });
  const ends = await relocateEnds(host, from.within?.descriptor, to.within?.descriptor, look, {
    source: (relocated) => place(from, relocated) !== undefined,
    destination: (relocated) => place(to, relocated) !== undefined,
  });
  if (ends === undefined) return { kind: 'failed', failure: from.within === undefined ? 'action-failed' : 'target-not-found' };
  const { width, height } = ends.screen.viewport;
  const points: ViewportPoint[] = [];
  for (const [index, end] of [from, to].entries()) {
    if (end.within === undefined) {
      if (width !== viewport.width || height !== viewport.height) {
        return { kind: 'failed', failure: 'viewport-changed', why: `recorded at ${viewport.width}x${viewport.height}, the screen is ${width}x${height}` };
      }
      points.push(end.point);
      continue;
    }
    const relocated = ends.ends[index];
    const at = place(end, relocated);
    if (at === undefined) {
      if (ends.refused) return { kind: 'failed', failure: 'target-ambiguous' };
      return { kind: 'failed', failure: relocated?.kind === 'failed' ? relocated.failure : 'target-not-found' };
    }
    points.push(at);
  }
  const [start, finish] = points;
  return start === undefined || finish === undefined ? { kind: 'failed', failure: 'action-failed' } : { kind: 'placed', from: start, to: finish };
}

function placeWithin(
  relocated: Relocated,
  planned: { readonly descriptor: TraceTargetDescriptor; readonly fx: number; readonly fy: number; readonly point: ViewportPoint; readonly viewport: TraceViewport },
): ViewportPoint | undefined {
  const inside = (box: Box, live: TraceViewport): ViewportPoint | undefined => {
    const at = { x: box.x + planned.fx * box.width, y: box.y + planned.fy * box.height };
    const kept = clampToViewport(at, live);
    return containsPoint(box, kept) ? at : undefined;
  };
  if (relocated.kind === 'found') {
    const box = visibleBox(relocated.node);
    return box === undefined ? undefined : inside(box, relocated.screen.viewport);
  }
  // A named match refused as a twin of the recorded node is no choice to
  // settle: the point may sit on the twin.
  if (isIdTarget(planned.descriptor)) return undefined;
  if (relocated.failure !== 'target-ambiguous' || relocated.twinLeft === true || relocated.screen === undefined) return undefined;
  const { viewport, nodes } = relocated.screen;
  if (viewport.width !== planned.viewport.width || viewport.height !== planned.viewport.height) return undefined;
  const boxes = relocated.candidates.map((id) => visibleBox(nodes.get(id)));
  const containing = boxes.filter((box): box is Box => box !== undefined && containsPoint(box, planned.point));
  if (containing.length === 1) {
    const picked = containing[0]!;
    const at = inside(picked, viewport);
    if (at === undefined) return undefined;
    const kept = clampToViewport(at, viewport);
    const overlapped = boxes.some((box) => box !== undefined && box !== picked && containsPoint(box, kept));
    return overlapped ? undefined : at;
  }
  return containing.length > 1 && nested(containing) ? planned.point : undefined;
}

function nested(boxes: readonly Box[]): boolean {
  const byArea = boxes.toSorted((a, b) => a.width * a.height - b.width * b.height);
  return byArea.every((box, index) => index === 0 || containsBox(box, byArea[index - 1]!));
}

function containsBox(outer: Box, inner: Box): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function visibleBox(node: RedactedNode | undefined): Box | undefined {
  return node?.states?.hidden === true ? undefined : usableBox(node?.rect);
}

function usableBox(rect: SemanticNode['rect']): Box | undefined {
  return rect === undefined || rect.width <= 0 || rect.height <= 0 ? undefined : rect;
}

async function scrollOnce(
  host: ReplayHost,
  direction: ScrollDirection,
  list: ScrolledList | undefined,
  look: Look,
): Promise<{ readonly kind: 'list' | 'viewport' } | { readonly kind: 'failed'; readonly failure: RelocationFailure }> {
  if (list !== undefined) {
    const relocated = await relocate(host, list.descriptor, look);
    if (relocated.kind === 'found') {
      await host.actions.scroll(direction, new ReplayTarget(list.descriptor, relocated));
      return { kind: 'list' };
    }
    const twinLeft = relocated.failure === 'target-ambiguous' && relocated.twinLeft === true;
    if (twinLeft || (list.spans ?? 0) < MAIN_LIST_SHARE) return { kind: 'failed', failure: relocated.failure };
  }
  await host.actions.scroll(direction);
  return { kind: 'viewport' };
}

/**
 * The screen a poll starts from: one already in hand, which nothing has
 * happened to since it was captured, or a fresh capture settled as far as
 * the previous action requires.
 */
type Look = { readonly onPath?: string | undefined } & (
  | { readonly kind: 'in-hand'; readonly screen: SemanticScreen }
  | { readonly kind: 'capture'; readonly settle: SettleMode }
);

const HELD_STILL: Look = { kind: 'capture', settle: 'held-still' };

function lookBeforeAction(previous: RecordedAction | undefined, initial: SemanticScreen | undefined): Look {
  if (previous !== undefined) return { kind: 'capture', settle: SETTLE_AFTER[previous.name].look };
  return initial === undefined ? HELD_STILL : { kind: 'in-hand', screen: initial };
}

async function checkBeforeDispatch(host: ReplayHost, look: Look): Promise<SemanticScreen> {
  const screen = await pollSettled(host, (current) => current, look);
  if (!screen) throw new ReplayGuardError('incomplete screen before the next action', 'action-failed');
  return screen;
}

/** A timed-out capture must release its queue turn before the live executor can observe. */
async function captureBefore(host: ScreenHost, mode: SettleMode, deadline: Deadline, target?: TraceTargetDescriptor) {
  const left = deadline.remaining();
  if (!left) return undefined;
  const timeout = new Error('replay capture timed out');
  try {
    const screen = await withScopedBudget(left, host.signal, () => timeout, (signal) =>
      host.observe(mode, target, { signal, remainingMs: () => deadline.remaining() }));
    return deadline.expired() ? undefined : screen;
  } catch (cause) {
    // The engine can hit the same deadline before the outer timer fires.
    if (isReplayFatal(cause, host.signal)) throw cause;
    if (cause === timeout || (deadline.remaining() <= POLL_INTERVAL_MS && isOperationTimeout(cause))) return undefined;
    throw cause;
  }
}

/**
 * Probes the first look, then re-probes fresh raw captures on a fixed
 * backoff until the probe answers or the wait runs out: a screen
 * mid-transition gets a few looks before replay gives the step up. The first
 * look settles as far as the previous action's policy asks, because replay
 * executes recorded actions far faster than the run that recorded them;
 * without that wait an action can land while the app is still reacting to
 * the previous one (a form mid-clear, a list mid-update) and commit
 * something the recorded run never did. A screen the caller already settled
 * (the step's start capture) is read as it is.
 */
async function pollSettled<T>(
  host: ScreenHost,
  probe: (screen: SemanticScreen) => T | undefined,
  look: Look,
  deadline = new Deadline(RETRY_TIMEOUT_MS),
  target?: TraceTargetDescriptor,
): Promise<T | undefined> {
  let screen = look.kind === 'in-hand' ? look.screen : await captureBefore(host, look.settle, deadline, target);
  let wrongPath = look.onPath !== undefined;
  for (let attempt = 0; screen && !deadline.expired(); attempt += 1) {
    if (screen.kind === 'pixels') throw new ReplayGuardError('the target needs a semantic screen', 'target-not-found');
    if (!host.traceEligible) throw new ReplayGuardError('incomplete screen before the next action', 'action-failed');
    // A delayed navigation can leave the previous screen visible with an identical Pay button.
    wrongPath = look.onPath !== undefined && screen.path !== look.onPath;
    const answer = wrongPath ? undefined : probe(screen);
    if (answer !== undefined) return answer;
    // The backoff's last delay repeats until the wait runs out: the list
    // shapes the first looks, the timeout bounds them, as the docs promise.
    const left = deadline.remaining();
    const delay = Math.min(left, RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!);
    if (delay <= 0 || host.remainingMs() <= delay) break;
    await sleep(delay, host.signal);
    screen = await captureBefore(host, 'raw', deadline, target);
  }
  if (wrongPath) throw new ReplayGuardError('the recorded screen did not appear before the next action', 'target-not-found');
  return undefined;
}

function isUncertainCommit(cause: unknown): boolean {
  return hasCause(cause, ({ code }) => code === 'ACTION_MAY_HAVE_COMMITTED');
}

function isReplayFatal(cause: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isRuntimeHardStop(cause);
}

function firstLine(cause: unknown): string | undefined {
  if (!(cause instanceof Error) && typeof cause !== 'string') return undefined;
  const message = typeof cause === 'string' ? cause : cause.message;
  const line = message?.split('\n')[0]?.trim();
  return line === undefined || line === '' ? undefined : line;
}
