import type { CaptureScreenshotResult, PressOptions } from 'agent-device';
import { EngineError, isTimeoutReason, withTimeout, type ScrollDirection, type ViewportSize } from '@e2e-dev/core/engine';
import type { AgentDeviceClient } from './options.ts';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

export interface ScrollBox extends Rect {
  readonly hiddenAbove: boolean;
  readonly hiddenBelow: boolean;
}

export function cancelled(text: string): EngineError {
  return new EngineError('CANCELLED', text, { retryable: false });
}

const MIN_ANSWER_MS = 250;

export class InputBudget {
  private readonly endsAt: number;
  private sent = false;

  constructor(
    private readonly label: string,
    timeoutMs: number,
    private readonly track: <T>(pending: Promise<T>, kind: 'read' | 'input' | 'swipe') => Promise<T>,
    private readonly signal: AbortSignal,
  ) {
    this.endsAt = Date.now() + timeoutMs;
  }

  press(client: AgentDeviceClient, options: PressOptions): Promise<unknown> {
    return this.send((signal) => client.interactions.press({ ...options, signal }));
  }

  swipe<T>(dispatch: () => Promise<T>, holdMs = 0): Promise<T> {
    return this.send(dispatch, holdMs, 'swipe');
  }

  send<T>(dispatch: (signal: AbortSignal) => Promise<T>, minimumMs = 0, kind: 'input' | 'swipe' = 'input'): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    if (minimumMs >= remaining) {
      const left = `needs more than ${minimumMs} ms, but only ${Math.floor(remaining)} ms of its timeout are left`;
      return Promise.reject(
        this.sent
          ? new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} sent partial input, and the next part ${left}. Raise the timeout.`, {
            retryable: false,
            cause: new EngineError('OPERATION_TIMEOUT', `${this.label} ${left}`, { retryable: false }),
          })
          : new EngineError('NOT_ACTIONABLE', `${this.label} ${left}. Raise the timeout.`, { retryable: false }),
      );
    }
    const answerMs = Math.max(remaining, MIN_ANSWER_MS);
    const deadline = new AbortController();
    const requestSignal = AbortSignal.any([this.signal, deadline.signal]);
    const pending = this.track(dispatch(requestSignal), kind);
    this.sent = true;
    return withTimeout(pending, answerMs, () => {
      deadline.abort();
      return this.maybeCommitted();
    });
  }

  read<T>(dispatch: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    const deadline = new AbortController();
    const requestSignal = AbortSignal.any([this.signal, deadline.signal]);
    return withTimeout(this.track(dispatch(requestSignal), 'read'), remaining, () => {
      deadline.abort();
      return this.sent
        ? this.maybeCommitted()
        : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before the device answered`, { retryable: false });
    });
  }

  settle(cause: unknown, mutated = false): unknown {
    if (!this.signal.aborted || !isTimeoutReason(this.signal.reason)) return cause;
    if (!isCancellation(cause, this.signal.reason)) return cause;
    return this.sent || mutated
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false, cause });
  }

  async attempt(run: () => Promise<unknown>, refused: (error: unknown) => boolean): Promise<void> {
    const previous = this.sent;
    try {
      await run();
    } catch (error) {
      if (refused(error)) this.sent = previous;
      throw error;
    }
  }

  get hasSent(): boolean {
    return this.sent;
  }

  remainingMs(): number {
    return this.endsAt - Date.now();
  }

  private spent(): EngineError {
    return this.sent
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false });
  }

  private maybeCommitted(): EngineError {
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} timed out before the device answered; its input may have been dispatched`, {
      retryable: false,
      cause: new EngineError('OPERATION_TIMEOUT', `${this.label} timed out`, { retryable: false }),
    });
  }
}

function isCancellation(cause: unknown, reason: unknown): boolean {
  if (cause === reason) return true;
  if (cause instanceof EngineError) return cause.code === 'CANCELLED' || cause.code === 'OPERATION_TIMEOUT';
  return cause instanceof Error && cause.name === 'AbortError';
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

export function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

export function sanitizeFilename(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || 'artifact';
}

export interface Drag {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
}

const DRAG_START = 0.25;

const MAX_SINGLE_DRAG = 0.65;

export type BoxUnit = 'points' | 'dp' | 'px';

const MIN_CENTRING_MOVE: Readonly<Record<BoxUnit, number>> = { points: 16, dp: 12, px: 32 };

export function swipeDrags(box: Rect, direction: ScrollDirection, distance: number): Drag[] {
  const count = Math.ceil(distance / MAX_SINGLE_DRAG);
  const drag = dragWithin(box, direction, distance / count);
  return Array.from({ length: count }, () => drag);
}

export function dragWithin(box: Rect, direction: ScrollDirection, distance: number): Drag {
  const vertical = direction === 'up' || direction === 'down';
  const extent = vertical ? box.height : box.width;
  const sign = direction === 'down' || direction === 'right' ? -1 : 1;
  const start = (vertical ? box.y : box.x) + extent * (sign < 0 ? 1 - DRAG_START : DRAG_START);
  const travel = sign * extent * distance;
  return vertical
    ? { x: box.x + box.width / 2, y: start, dx: 0, dy: travel }
    : { x: start, y: box.y + box.height / 2, dx: travel, dy: 0 };
}

const PX_TO_DP_ROUNDING = 0.01;

export function centringDrags(rect: Rect, container: ScrollBox, unit: BoxUnit): Drag[] {
  const top = container.y;
  const bottom = container.y + container.height;
  const end = rect.y + rect.height;
  const cutAbove = rect.y < top - 1 || (container.hiddenAbove && rect.y <= top + PX_TO_DP_ROUNDING);
  const cutBelow = end > bottom + 1 || (container.hiddenBelow && end >= bottom - PX_TO_DP_ROUNDING);
  if (!cutAbove && !cutBelow) return [];

  const offset = rect.height > container.height
    ? Math.max(rect.y - top, 0) + Math.min(end - bottom, 0)
    : rect.y + rect.height / 2 - (top + container.height / 2);
  const direction = offset > 0 ? 'down' : 'up';
  if (Math.abs(offset) < MIN_CENTRING_MOVE[unit]) return [];
  return swipeDrags(container, direction, Math.min(Math.abs(offset) / container.height, 1));
}

export function screenLocation(app: string | undefined, title: string | undefined): string | undefined {
  const parts = [app, title]
    .map((part) => (part === undefined ? '' : part.replaceAll(/\s+/g, ' ').trim()))
    .filter((part) => part !== '');
  return parts.length === 0 ? undefined : parts.join(' / ');
}

export type RawScreenshotResult = Partial<Pick<CaptureScreenshotResult, 'path' | 'width' | 'height' | 'logicalWidth' | 'logicalHeight' | 'pixelDensity' | 'coordinates'>>;

export function logicalScreenSize(
  result: RawScreenshotResult,
): ViewportSize | undefined {
  const { logicalWidth, logicalHeight, width, height, pixelDensity } = result;
  if (logicalWidth !== undefined && logicalHeight !== undefined) return screenSize(logicalWidth, logicalHeight);
  if (width === undefined || height === undefined || pixelDensity === undefined || !(pixelDensity > 0)) return undefined;
  return screenSize(width / pixelDensity, height / pixelDensity);
}

function screenSize(width: number, height: number): ViewportSize | undefined {
  return width <= 0 || height <= 0 ? undefined : { width, height };
}

export type InstallIdentity = Pick<Awaited<ReturnType<AgentDeviceClient['apps']['install']>>, 'appId' | 'bundleId' | 'package'>;

export function installedIdentity(result: InstallIdentity, app: string | undefined, build: string, namedBy: string): { app: string; bundleId?: string } {
  const identity = result.bundleId ?? result.package ?? result.appId;
  const opensBy = identity ?? app;
  if (opensBy === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `installed ${build}, but agent-device reported no bundle id or package for it, so nothing can open it: name the app with ${namedBy}`,
      { retryable: false },
    );
  }
  return { app: opensBy, ...(identity === undefined ? {} : { bundleId: identity }) };
}
