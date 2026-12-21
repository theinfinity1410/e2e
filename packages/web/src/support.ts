import { statSync, type Stats } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import type { ElementHandle, Frame, FrameLocator, Locator as PwLocator, Mouse, Page } from 'playwright-core';
import { EngineError, withinCleanupBudget, type EngineCall, type ScrollDirection, type ViewportPoint, type ViewportSize } from '@e2e-dev/core/engine';
import { ConfigurationError, InfrastructureError, TestError } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';
import type { ClockHost } from './clock.ts';
import { CLOSED_SHADOW_ROOTS_KEY } from './closed-shadow.ts';

export const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

export async function currentViewport(page: Page): Promise<ViewportSize> {
  const emulated = page.viewportSize();
  if (emulated !== null) return emulated;
  return page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
}

export async function traverseHistory(page: Page, direction: 'back' | 'forward', browser: BrowserName, operation: EngineCall): Promise<void> {
  const noEntry = () => new EngineError('NOT_ACTIONABLE', `the tab has no page to go ${direction} to`, { retryable: false });
  let timeout = operation.timeoutMs;

  if (browser === 'chromium') {
    const deadline = Date.now() + operation.timeoutMs;
    const cdp = await page.context().newCDPSession(page);

    try {
      const { currentIndex, entries } = await cdp.send('Page.getNavigationHistory');
      if (entries[currentIndex + (direction === 'back' ? -1 : 1)] === undefined) throw noEntry();
    } finally {
      void cdp.detach().catch(() => undefined);
    }

    operation.signal.throwIfAborted();
    timeout = deadline - Date.now();
    if (timeout <= 0) throw new EngineError('OPERATION_TIMEOUT', 'navigation timed out', { retryable: false });
  }

  let navigated = false;
  const onNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) navigated = true;
  };

  page.on('framenavigated', onNavigated);

  try {
    const response = direction === 'back'
      ? await page.goBack({ waitUntil: 'load', timeout })
      : await page.goForward({ waitUntil: 'load', timeout });

    if (response === null && !navigated) throw noEntry();
  } finally {
    page.off('framenavigated', onNavigated);
  }
}

interface Point {
  x: number;
  y: number;
}

function centreOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function withinViewport(point: Point, viewport: { width: number; height: number }): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height;
}

export type ActionTarget =
  | { readonly kind: 'locator'; readonly locator: PwLocator }
  | { readonly kind: 'element'; readonly element: ElementHandle<Element>; readonly rematch?: (frameHidden: boolean) => Promise<boolean> };

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Actionable = Pick<
  PwLocator,
  | 'click'
  | 'dblclick'
  | 'fill'
  | 'press'
  | 'hover'
  | 'scrollIntoViewIfNeeded'
  | 'selectOption'
  | 'setInputFiles'
>;

export function asActionable(target: ActionTarget): Actionable {
  return target.kind === 'locator' ? target.locator : target.element;
}

export async function targetPage(target: ActionTarget): Promise<Page> {
  if (target.kind === 'locator') return target.locator.page();
  const frame = await target.element.ownerFrame();
  if (frame === null) throw invalidState('element is detached from every frame');
  return frame.page();
}

function targetBoundingBox(target: ActionTarget, timeout: number): Promise<Rect | null> {
  return target.kind === 'locator'
    ? target.locator.boundingBox({ timeout })
    : target.element.boundingBox();
}

async function scrollIntoViewNearest(target: ActionTarget): Promise<void> {
  const scroll = (el: Element): void => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  if (target.kind === 'locator') await target.locator.evaluate(scroll);
  else await target.element.evaluate(scroll);
}

export async function performPointerDrag(
  source: ActionTarget,
  destination: ActionTarget,
  timeout: number,
): Promise<void> {
  await asActionable(source).hover({ timeout });
  const page = await targetPage(source);
  const viewport = await currentViewport(page);
  let from = await targetBoundingBox(source, timeout);
  let to = await targetBoundingBox(destination, timeout);

  if (to !== null && !withinViewport(centreOf(to), viewport)) {
    await scrollIntoViewNearest(destination);
    from = await targetBoundingBox(source, timeout);
    to = await targetBoundingBox(destination, timeout);
  }

  if (from === null || to === null) {
    throw new EngineError('NOT_ACTIONABLE', 'a drag endpoint has no visible bounding box', {
      retryable: false,
    });
  }
  const start = centreOf(from);
  const end = centreOf(to);
  for (const [label, point] of [
    ['source', start],
    ['destination', end],
  ] as const) {
    if (!withinViewport(point, viewport)) {
      throw new EngineError(
        'NOT_ACTIONABLE',
        `the drag ${label} is outside the viewport at (${Math.round(point.x)}, ${Math.round(point.y)}) ` +
          `of ${viewport.width}x${viewport.height}: the two endpoints cannot be reached in one gesture`,
        { retryable: false },
      );
    }
  }
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 2 });
  await page.mouse.move(end.x, end.y);
  await page.mouse.up();
}

// oxlint-disable-next-line no-control-regex -- intentionally matches the ESC control character
const ANSI_PATTERN = /\u001b\[\d+(?:;\d+)*m/g;

export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : typeof value;
}

export function message(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(ANSI_PATTERN, '');
}

export function statPath(file: string): Stats | Error {
  try {
    return statSync(file);
  } catch (cause) {
    return cause as Error;
  }
}

export function sanitizeFilename(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || 'artifact';
}

export function isPwTimeout(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'TimeoutError';
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function cancelled(text: string): EngineError {
  return new EngineError('CANCELLED', text, { retryable: false });
}

export class BackgroundHandlers {
  private readonly running = new Map<Promise<void>, string>();
  private abandoned = false;

  constructor(private readonly report: (error: unknown) => void = () => undefined) {}

  fail(error: Error): void {
    if (this.abandoned) return;
    this.send(error);
  }

  track(kind: string, work: Promise<void>): void {
    const tracked: Promise<void> = work.then(() => undefined, () => undefined);
    this.running.set(tracked, kind);
    void tracked.then(() => this.running.delete(tracked));
  }

  async flush(call: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    if (this.abandoned || this.running.size === 0) return;
    const waited = [...this.running.keys()];
    await withinCleanupBudget(Promise.all(waited), call);
    const outlived = waited.flatMap((task) => {
      const kind = this.running.get(task);
      return kind === undefined ? [] : [kind];
    });
    if (outlived.length === 0) return;
    const kinds = [...new Set(outlived)].toSorted((a, b) => {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    }).join(' and ');
    this.running.clear();
    this.send(new InfrastructureError('CLEANUP_TIMEOUT', `a ${kinds} handler was still running when the cleanup budget ended; anything it throws now is dropped`));
    this.abandoned = true;
  }

  private send(error: Error): void {
    try {
      this.report(error);
    } catch {
    }
  }
}

const CLASSIFIED_NAMES: ReadonlySet<string> = new Set([
  'EngineError',
  'TestError',
  'ConfigurationError',
  'InfrastructureError',
]);

export function isClassified(cause: unknown): cause is Error {
  if (cause instanceof EngineError || cause instanceof TestError) return true;
  if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) return true;
  return cause instanceof Error && CLASSIFIED_NAMES.has(cause.name);
}

export function isTestErrorCode(cause: unknown, code: string): cause is Error & { readonly code: string } {
  return cause instanceof Error && cause.name === 'TestError' && (cause as { code?: unknown }).code === code;
}

export const POST_DISPATCH_PATTERN =
  /^\s*- (performing \w+ action|[\w ]+ action done|waiting for scheduled navigations to finish)\s*$/im;

export function dispatchedInput(cause: unknown): boolean {
  const log = typeof cause === 'object' && cause !== null && 'log' in cause && Array.isArray(cause.log) ? cause.log : [];
  return POST_DISPATCH_PATTERN.test([message(cause), ...log.filter((line): line is string => typeof line === 'string')].join('\n'));
}

export function translatePwError(cause: unknown, operation: string): Error {
  if (isClassified(cause)) return cause;
  if (isPwTimeout(cause)) {
    return new EngineError('OPERATION_TIMEOUT', `${operation} timed out: ${message(cause)}`, {
      retryable: false,
      cause,
    });
  }
  if (isSelectorParseError(cause)) {
    return new TestError('INVALID_LOCATOR', `${operation} failed: ${message(cause)}`, { cause });
  }
  return new EngineError('ENGINE_FAILURE', `${operation} failed: ${message(cause)}`, {
    retryable: false,
    cause,
  });
}

const SELECTOR_PARSE_PATTERN = /while parsing (?:css )?selector|Malformed selector:/i;

const LOCATOR_EXPRESSION_PARSE_PATTERN = /\blocator\.\w+:.*(?:is not a valid XPath expression|Invalid regular expression)/i;

export function isSelectorParseError(cause: unknown): boolean {
  const text = message(cause);
  return SELECTOR_PARSE_PATTERN.test(text) || LOCATOR_EXPRESSION_PARSE_PATTERN.test(text);
}

const STALE_PATTERN = /detached|not attached|resolved to hidden|no element|not found/i;

const NAVIGATION_RACE_PATTERN =
  /execution context was destroyed|because of a navigation|navigating and changing the content|frame was detached|frame got detached|node is detached from document/i;

export function isNavigationRace(cause: unknown): boolean {
  return NAVIGATION_RACE_PATTERN.test(message(cause));
}

export async function pageScriptFailure(
  scope: Page | FrameLocator,
  cause: unknown,
  operation: string,
  timeoutMs: number,
): Promise<TestError | undefined> {
  if (isClassified(cause) || isPwTimeout(cause) || isNavigationRace(cause)) return undefined;
  const root = scope.locator(':root');
  const alive = (): Promise<boolean> => root.count().then(() => true, () => false);
  if (!(await alive())) return undefined;
  try {
    await root.evaluate(() => 0, undefined, { timeout: Math.max(timeoutMs, 1) });
    return undefined;
  } catch (probe) {
    if (isPwTimeout(probe) || isNavigationRace(probe)) return undefined;
  }
  if (!(await alive())) return undefined;
  return new TestError(
    'EVALUATE_FAILED',
    `${operation} failed: the page deleted or replaced a JavaScript built-in that in-page automation code needs: ${message(cause)}`,
    { cause },
  );
}

export function navigationStaleOr(cause: unknown, operation: string): Error {
  if (!isClassified(cause) && !isPwTimeout(cause) && isNavigationRace(cause)) {
    return new EngineError('NODE_STALE', `${operation}: ${message(cause)}`, {
      retryable: true,
      cause,
    });
  }
  return translatePwError(cause, operation);
}

export function staleOr(cause: unknown, operation: string): Error {
  if (isClassified(cause) || isPwTimeout(cause)) return translatePwError(cause, operation);
  if (isSelectorParseError(cause)) return translatePwError(cause, operation);
  const text = message(cause);
  if (STALE_PATTERN.test(text) || isNavigationRace(cause)) {
    return new EngineError('NODE_STALE', `${operation}: ${text}`, { retryable: true, cause });
  }
  return translatePwError(cause, operation);
}

export async function performPointSwipe(
  page: Page,
  point: ViewportPoint,
  direction: ScrollDirection,
  distance: number,
  signal?: AbortSignal,
  onInputSent?: () => void,
): Promise<void> {
  signal?.throwIfAborted();
  await page.mouse.move(point.x, point.y);
  signal?.throwIfAborted();
  const { extent } = await page.evaluate(scrollExtent, { direction, at: point, closedRootsKey: CLOSED_SHADOW_ROOTS_KEY });
  signal?.throwIfAborted();
  const [deltaX, deltaY] = scrollDelta(direction, Math.max(1, Math.round(extent * distance)));
  onInputSent?.();
  await wheelRendered(page, deltaX, deltaY);
}

export function nearestPixel(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

export async function performPointDrag(
  mouse: Mouse,
  start: ViewportPoint,
  end: ViewportPoint,
  durationMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  const from = nearestPixel(start);
  const to = nearestPixel(end);
  const middle = nearestPixel({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
  await mouse.move(from.x, from.y);
  await mouse.down();
  try {
    if (durationMs !== undefined) {
      const steps = Math.max(2, Math.round(durationMs / 16));
      const startedAt = performance.now();
      for (let step = 1; step <= steps; step += 1) {
        const due = startedAt + (durationMs * step) / steps;
        await setTimeout(Math.max(0, due - performance.now()), undefined, { signal });
        await mouse.move(
          from.x + ((to.x - from.x) * step) / steps,
          from.y + ((to.y - from.y) * step) / steps,
        );
      }
    } else {
      await mouse.move(middle.x, middle.y);
      await mouse.move(to.x, to.y);
    }
  } finally {
    await mouse.up();
  }
}

export async function performElementSwipe(
  target: ActionTarget,
  direction: ScrollDirection,
  distance: number,
  timeout: number,
): Promise<void> {
  const aimed = await (target.kind === 'locator'
    ? target.locator.evaluate(wheelAim, undefined, { timeout })
    : target.element.evaluate(wheelAim));
  if (aimed.aim === 'blocked') await asActionable(target).hover({ timeout });
  const box = aimed.aim === 'blocked' ? await targetBoundingBox(target, timeout) : aimed.box;
  if (box === null) {
    throw new EngineError('NOT_ACTIONABLE', 'element has no visible bounding box', {
      retryable: false,
    });
  }
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const [deltaX, deltaY] = scrollDelta(direction, Math.max(1, Math.round(extent * distance)));
  const page = await targetPage(target);
  if (aimed.aim === 'centre') await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await wheelRendered(page, deltaX, deltaY);
}

async function wheelRendered(page: Page, deltaX: number, deltaY: number): Promise<void> {
  await page.mouse.wheel(deltaX, deltaY);
  await page.evaluate(nextRenderedFrame);
}

export function nextRenderedFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  // oxlint-disable-next-line no-underscore-dangle -- Playwright's name for its page clock, which keeps the native timers
  const native = (window as ClockHost).__pwClock?.builtins ?? window;
  return new Promise((resolve) => native.requestAnimationFrame(() => native.setTimeout(resolve, 0)));
}

type WheelAim =
  | { readonly aim: 'pointer' | 'centre'; readonly box: { x: number; y: number; width: number; height: number } }
  | { readonly aim: 'blocked' };

function wheelAim(element: Element): WheelAim {
  if (window !== window.top || element.getClientRects().length === 0) return { aim: 'blocked' };
  const rect = element.getBoundingClientRect();
  const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  if (element.matches(':hover')) return { aim: 'pointer', box };
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return hit !== null && element.contains(hit) ? { aim: 'centre', box } : { aim: 'blocked' };
}

export function scrollExtent({ direction, at, closedRootsKey, touch, page = false }: {
  direction: ScrollDirection;
  at: ViewportPoint;
  closedRootsKey: string;
  touch?: { readonly share: number; readonly slop: number };
  page?: boolean;
}): { extent: number; box?: { x: number; y: number; width: number; height: number }; start?: ViewportPoint; inFrame?: boolean } {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  const closedRoots = (globalThis as Record<symbol, unknown>)[Symbol.for(closedRootsKey)] as WeakMap<Element, ShadowRoot> | undefined;
  const hitAt = (point: ViewportPoint): Element | null => {
    let node = document.elementFromPoint(point.x, point.y);
    while (node !== null) {
      const root: ShadowRoot | null | undefined = node.shadowRoot ?? closedRoots?.get(node);
      const inner = root?.elementFromPoint(point.x, point.y) ?? null;
      if (inner === null || inner === node) break;
      node = inner;
    }
    return node;
  };

  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
    && !contained(rootStyle) && !contained(getComputedStyle(document.body));

  const slotOf = (element: Element): Element | null => {
    if (element.assignedSlot !== null) return element.assignedSlot;
    const root = element.parentElement === null ? undefined : closedRoots?.get(element.parentElement);
    return root === undefined ? null : [...root.querySelectorAll('slot')].find((slot) => slot.assignedNodes().includes(element)) ?? null;
  };
  const parentOf = (element: Element): Element | null => {
    const slot = slotOf(element);
    if (slot !== null) return slot;
    if (element.parentElement !== null) return element.parentElement;
    const parent = element.parentNode;
    return parent !== null && parent.nodeType === 11 && 'host' in parent ? (parent as ShadowRoot).host : null;
  };

  const reversed = (node: Element, style: CSSStyleDeclaration): boolean => {
    const position = vertical ? node.scrollTop : node.scrollLeft;
    if (position !== 0) return position < 0;
    const inline = vertical !== style.writingMode.startsWith('horizontal');
    const startsAtFarEdge = inline ? (style.direction === 'rtl') !== (style.writingMode === 'sideways-lr') : style.writingMode.endsWith('-rl');
    const flexDirection = style.display.includes('flex') ? style.flexDirection : '';
    return startsAtFarEdge !== (flexDirection === (inline ? 'row-reverse' : 'column-reverse'));
  };

  const containerOf = (start: Element | null): Element | null => {
    for (let node = start; node !== null && node !== document.documentElement; node = parentOf(node)) {
      const clientExtent = vertical ? node.clientHeight : node.clientWidth;
      const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
      const style = getComputedStyle(node);
      const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
      if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
        const offset = Math.abs(vertical ? node.scrollTop : node.scrollLeft);
        const towardEnd = (direction === 'down' || direction === 'right') !== reversed(node, style);
        const room = towardEnd ? scrollSize - clientExtent - offset : offset;
        if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') return node;
      }
    }
    return null;
  };

  const centre = hitAt(at);
  const container = page ? null : containerOf(centre);
  const extent = vertical ? (container?.clientHeight ?? window.innerHeight) : (container?.clientWidth ?? window.innerWidth);
  let box: { x: number; y: number; width: number; height: number } | undefined;
  if (container !== null) {
    const rect = container.getBoundingClientRect();
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const width = Math.max(0, Math.min(window.innerWidth, rect.right) - x);
    const height = Math.max(0, Math.min(window.innerHeight, rect.bottom) - y);
    if (width > 0 && height > 0) box = { x, y, width, height };
  }
  if (touch === undefined) return box === undefined ? { extent } : { extent, box };

  const pans = (start: Element): boolean => {
    const limit = container ?? document.documentElement;
    for (let node: Element | null = start; node !== null; node = parentOf(node)) {
      const tokens = getComputedStyle(node).touchAction.split(/\s+/);
      const allowed = tokens.includes('auto') || tokens.includes('manipulation') || tokens.includes(vertical ? 'pan-y' : 'pan-x') || tokens.includes(`pan-${direction}`);
      if (!allowed) return false;
      if (node === limit) return true;
    }
    return true;
  };
  const area = box ?? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const travel = Math.max(1, Math.round(extent * touch.share)) + touch.slop;
  const offset = (direction === 'down' || direction === 'right' ? travel : -travel) / 2;
  const inside = (value: number, start: number, size: number): number => Math.min(start + size - 1, Math.max(start + 1, value));
  const ideal = {
    x: inside(area.x + area.width / 2 + (vertical ? 0 : offset), area.x, area.width),
    y: inside(area.y + area.height / 2 + (vertical ? offset : 0), area.y, area.height),
  };
  const frameOf = (hit: Element | null): Element | null => (hit?.tagName === 'IFRAME' ? hit : null);
  const centreFrame = page ? null : frameOf(centre);
  const inFrame = centreFrame === null ? {} : { inFrame: true };
  for (const share of [1, 0.75, 0.5, 0.25, 0]) {
    const candidate = { x: Math.round(at.x + (ideal.x - at.x) * share), y: Math.round(at.y + (ideal.y - at.y) * share) };
    const hit = hitAt(candidate);
    if (hit === null || containerOf(hit) !== container || !pans(hit) || frameOf(hit) !== centreFrame) continue;
    return { extent, ...(box === undefined ? {} : { box }), start: candidate, ...inFrame };
  }
  return { extent, ...(box === undefined ? {} : { box }), ...(page ? {} : { start: at }), ...inFrame };
}

export function scrollDelta(direction: ScrollDirection, distance: number): [number, number] {
  switch (direction) {
    case 'down':
      return [0, distance];
    case 'up':
      return [0, -distance];
    case 'right':
      return [distance, 0];
    case 'left':
      return [-distance, 0];
  }
}
