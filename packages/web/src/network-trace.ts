
import type { EngineEvent } from '@e2e-dev/core/engine';

const TRACED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'document', 'eventsource', 'ping', 'beacon']);
export const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
export const BODY_READ_TIMEOUT_MS = 250;
const OPEN_ERROR_RESPONSE_MS = 500;
const FLUSH_TIMEOUT_MS = 500;
const MAX_ERROR_RAW_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_BODY_READS = 8;

function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

export function isHttpUrl(url: string): boolean {
  const protocol = URL.parse(url)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

function isMissingFavicon(status: number, url: string): boolean {
  return status === 404 && URL.parse(url)?.pathname === '/favicon.ico';
}

export function mediaTypeOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return media === undefined || media === '' ? undefined : media;
}

function charsetOf(contentType: string | undefined): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '');
  return match?.[1];
}

function decodeBody(bytes: Uint8Array, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function isTextLikeMediaType(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/json' ||
    mediaType?.endsWith('+json') === true ||
    mediaType?.startsWith('text/') === true ||
    mediaType === 'application/xml' ||
    mediaType?.endsWith('+xml') === true ||
    mediaType === 'application/x-www-form-urlencoded'
  );
}

export function declaredContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

export async function raceTimeout<T>(promise: Promise<T>, deadlineMs: number): Promise<T | undefined> {
  const safe = promise.catch(() => undefined);
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | undefined>([
      safe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RequestTiming {
  readonly startedAt: string;
  readonly durationMs: number;
}

export interface BodyRead {
  readonly result: Promise<{ readonly bytes: Uint8Array | undefined; readonly wireBytes: number | undefined; readonly charset?: string }>;
  readonly settled: Promise<void>;
}

export interface ResponseFacts {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly resourceType: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly readBody: (maxBytes: number, declaredBytes: number | undefined) => BodyRead;
}

interface RequestFacts {
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
}

export interface NetworkTrace<R extends object> {
  response(request: R, facts: ResponseFacts): void;
  finished(request: R): void;
  failed(request: R, failure: string, facts: RequestFacts): void;
  abandon(request: R): void;
  flush(signal: AbortSignal): Promise<void>;
}

interface PendingResponse {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string | undefined;
  readonly isError: boolean;
  readonly resourceType: string;
  readonly contentType: string | undefined;
  readonly charset: string | undefined;
  readonly declaredBytes: number | undefined;
  readonly bodyEligible: boolean;
  readonly timing: RequestTiming;
  readonly readBody: ResponseFacts['readBody'];
}

export function createNetworkTrace<R extends object>(
  report: (event: EngineEvent, request: R) => void,
  options: { readonly traced: boolean },
  timing: (request: R) => RequestTiming,
): NetworkTrace<R> {
  const inFlight = new Set<Promise<void>>();
  const reported = new WeakMap<R, 'headers' | 'terminal'>();
  const pendingResponses = new Map<R, PendingResponse>();
  const openErrorTimers = new Map<R, ReturnType<typeof setTimeout>>();
  let flushing = false;
  let activeBodyReads = 0;
  let order: Promise<void> = Promise.resolve();

  const emitOnce = (request: R, event: EngineEvent, kind: 'headers' | 'terminal'): void => {
    const prior = reported.get(request);
    if (prior === 'terminal') return;
    if (kind === 'headers' && prior !== undefined) return;
    reported.set(request, kind);
    report(event, request);
  };

  const enqueue = (run: () => void | Promise<void>): void => {
    const task = order.then(run, run);
    order = task;
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  const runInOrder = (run: () => void): void => {
    if (inFlight.size === 0) run();
    else enqueue(run);
  };

  const emitResponse = (
    request: R,
    entry: PendingResponse,
    responseBytes: number | undefined,
    responseBody: string | undefined,
    finalDurationMs: number,
    kind: 'headers' | 'terminal',
  ): void => {
    emitOnce(
      request,
      {
        type: 'network',
        method: entry.method,
        url: entry.url,
        status: entry.status,
        ...(entry.statusText === undefined ? {} : { statusText: entry.statusText }),
        resourceType: entry.resourceType,
        startedAt: entry.timing.startedAt,
        durationMs: finalDurationMs,
        ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...(responseBytes === undefined ? {} : { responseBytes }),
        ...(responseBody === undefined ? {} : { responseBody }),
      },
      kind,
    );
  };

  const settledDuration = (request: R, entry: PendingResponse): number => Math.max(entry.timing.durationMs, timing(request).durationMs);

  const clearOpenTimer = (request: R): void => {
    const timer = openErrorTimers.get(request);
    if (timer === undefined) return;
    clearTimeout(timer);
    openErrorTimers.delete(request);
  };

  const emitOpen = (request: R): void => {
    clearOpenTimer(request);
    const entry = pendingResponses.get(request);
    if (entry === undefined) return;
    pendingResponses.delete(request);
    emitResponse(request, entry, entry.declaredBytes, undefined, settledDuration(request, entry), 'headers');
  };

  return {
    response(request, facts) {
      const { status, url, resourceType } = facts;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const isError = status >= 400;
      if (isError && isMissingFavicon(status, url)) return;
      if (!isError && (!options.traced || !TRACED_RESOURCE_TYPES.has(resourceType))) return;

      const { headers } = facts;
      const contentType = mediaTypeOf(headers['content-type']);
      const declaredBytes = declaredContentLength(headers['content-length']);
      const encoding = headers['content-encoding']?.trim().toLowerCase();
      const isCompressed = encoding !== undefined && encoding !== '' && encoding !== 'identity';
      const isAttachment = (headers['content-disposition']?.toLowerCase() ?? '').includes('attachment');
      const isStream = contentType === 'text/event-stream' || resourceType === 'eventsource';
      const bodyEligible =
        options.traced &&
        !flushing &&
        isError &&
        !isCompressed &&
        isHttpUrl(url) &&
        facts.method !== 'HEAD' &&
        !NO_BODY_STATUSES.has(status) &&
        !isAttachment &&
        !isStream &&
        (declaredBytes === undefined || declaredBytes <= MAX_ERROR_RAW_BODY_BYTES) &&
        (contentType === undefined || isTextLikeMediaType(contentType));

      const entry: PendingResponse = {
        method: facts.method,
        url,
        status,
        statusText: facts.statusText === '' ? undefined : facts.statusText,
        isError,
        resourceType,
        contentType,
        charset: charsetOf(headers['content-type']),
        declaredBytes,
        bodyEligible,
        timing: timing(request),
        readBody: facts.readBody,
      };

      if (!options.traced || isAttachment || isStream) {
        runInOrder(() => emitResponse(request, entry, declaredBytes, undefined, entry.timing.durationMs, 'headers'));
        return;
      }

      clearOpenTimer(request);
      pendingResponses.set(request, entry);
      if (isError) {
        const timer = setTimeout(() => {
          openErrorTimers.delete(request);
          const held = pendingResponses.get(request);
          if (held === undefined) return;
          pendingResponses.delete(request);
          const durationMs = settledDuration(request, held);
          runInOrder(() => emitResponse(request, held, held.declaredBytes, undefined, durationMs, 'headers'));
        }, OPEN_ERROR_RESPONSE_MS);
        timer.unref?.();
        openErrorTimers.set(request, timer);
      }
    },

    finished(request) {
      clearOpenTimer(request);
      const entry = pendingResponses.get(request);
      if (entry === undefined) return;
      pendingResponses.delete(request);
      const durationMs = settledDuration(request, entry);

      if (!entry.bodyEligible || flushing || activeBodyReads >= MAX_CONCURRENT_BODY_READS) {
        runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
        return;
      }

      activeBodyReads += 1;
      let reading: BodyRead;
      try {
        reading = entry.readBody(MAX_ERROR_RAW_BODY_BYTES, entry.declaredBytes);
      } catch {
        reading = { result: Promise.resolve({ bytes: undefined, wireBytes: undefined }), settled: Promise.resolve() };
      }
      void reading.settled.catch(() => undefined).finally(() => {
        activeBodyReads -= 1;
      });
      enqueue(async () => {
        const { bytes, wireBytes, charset } = await reading.result.catch(() => ({ bytes: undefined, wireBytes: undefined, charset: undefined }));
        let body: string | undefined;
        if (bytes !== undefined && !(entry.contentType === undefined && bytes.includes(0))) body = decodeBody(bytes, charset ?? entry.charset);
        emitResponse(request, entry, wireBytes ?? entry.declaredBytes, body, durationMs, 'terminal');
      });
    },

    failed(request, failure, facts) {
      clearOpenTimer(request);
      const entry = pendingResponses.get(request);
      pendingResponses.delete(request);
      if (reported.get(request) === 'terminal') return;
      if (isCancelled(failure)) {
        if (entry?.isError === true) {
          const durationMs = settledDuration(request, entry);
          runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
        } else {
          runInOrder(() => {
            reported.set(request, 'terminal');
          });
        }
        return;
      }
      const url = entry?.url ?? facts.url;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const settled = timing(request);
      const event: EngineEvent = {
        type: 'network',
        method: entry?.method ?? facts.method,
        url,
        ...(entry === undefined ? {} : { status: entry.status }),
        ...(entry?.statusText === undefined ? {} : { statusText: entry.statusText }),
        error: failure,
        resourceType: entry?.resourceType ?? facts.resourceType,
        startedAt: entry?.timing.startedAt ?? settled.startedAt,
        durationMs: Math.max(entry?.timing.durationMs ?? 0, settled.durationMs),
        ...(entry?.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...(entry?.declaredBytes === undefined ? {} : { responseBytes: entry.declaredBytes }),
      };
      runInOrder(() => emitOnce(request, event, 'terminal'));
    },

    abandon(request) {
      clearOpenTimer(request);
      if (pendingResponses.has(request)) runInOrder(() => emitOpen(request));
    },

    async flush(signal) {
      flushing = true;
      try {
        if (inFlight.size > 0 && !signal.aborted) {
          const pending = [...inFlight];
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(FLUSH_TIMEOUT_MS)]);
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<void>((resolve) => {
            if (deadline.aborted) {
              resolve();
              return;
            }
            onAbort = () => resolve();
            deadline.addEventListener('abort', onAbort, { once: true });
          });
          try {
            await Promise.race([Promise.allSettled(pending).then(() => undefined), aborted]);
          } finally {
            if (onAbort !== undefined) deadline.removeEventListener('abort', onAbort);
          }
        }
        for (const request of pendingResponses.keys()) emitOpen(request);
      } finally {
        flushing = false;
      }
    },
  };
}
