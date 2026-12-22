import { statSync, type Stats } from 'node:fs';
import { ConfigurationError, EngineError, InfrastructureError, TestError, withinCleanupBudget, type EngineCall, type ScrollDirection, type ViewportPoint } from '@e2e-dev/core/engine';

export const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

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
