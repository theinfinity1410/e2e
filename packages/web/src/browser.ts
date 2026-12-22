import type { JsonValue } from '@e2e-dev/core';
import type { WebResponse } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';
import type { BrowserClock } from './clock.ts';
import type { DialogHandler } from './dialogs.ts';
import type { WebMedia } from './media.ts';
import type { RequestTracker, TrackRequestsOptions, TrackRequestsPattern } from './request-tracker.ts';

/**
 * One of `json`, `body`, or `path`, or none for an empty body. `path` names a
 * file relative to the project root; its `Content-Type` follows its
 * extension unless `contentType` or a `content-type` header sets one.
 */
export type RouteFulfillResponse = {
  status?: number;
  /** Response headers; `set-cookie` may join several cookies with `\n`, as `route.fetch()` reports them. */
  headers?: Record<string, string>;
  /** Sets the `Content-Type` response header. */
  contentType?: string;
} & (
  | { json: JsonValue; body?: never; path?: never }
  | { body: string | Uint8Array; json?: never; path?: never }
  | { path: string; json?: never; body?: never }
  | { body?: never; json?: never; path?: never }
);

/** What `continue` changes about the request before it goes to the network. */
export interface RouteContinueOverrides {
  /** Resolved against the base URL like `goto`; must keep the request's scheme. */
  url?: string;
  /** Request method. */
  method?: string;
  /** Replaces every request header; `undefined` drops one, and the configured `headers` for an allowed origin are added on top. */
  headers?: Record<string, string | undefined>;
  /** Request body. */
  postData?: string;
}

/** A request the page made: what a route handler reads as `route.request` and `waitForRequest` returns. */
export interface WebRequest {
  /** Request URL. */
  readonly url: string;
  /** HTTP method, as the page sent it. */
  readonly method: string;
  /**
   * Request headers, lower-cased names. The cookie headers the browser adds
   * on its own are there only when a route intercepts the request, so always
   * in `route.request`.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** Request body as text; absent when the request has none. */
  readonly postData?: string;
}

/** What `waitForResponse` returns and its predicate reads: a `WebResponse` and the request it answers. */
export interface PageResponse extends WebResponse {
  /** The request this response answers. */
  readonly request: WebRequest;
}

export interface WebRoute {
  /** The intercepted request. */
  readonly request: WebRequest;
  /** Reads the upstream response without deciding the route or following redirects. */
  fetch(): Promise<WebResponse>;
  /** Fulfills the intercepted request once. */
  fulfill(response: RouteFulfillResponse): Promise<void>;
  /** Sends the intercepted request to the network once, skipping every other route. */
  continue(overrides?: RouteContinueOverrides): Promise<void>;
  /** Hands the intercepted request to the route registered before this one, or the network when none matches. */
  fallback(): Promise<void>;
  /** Aborts the intercepted request once. */
  abort(): Promise<void>;
}

/** Options for `context.route`. */
export interface RouteOptions {
  /** How many matching requests the route handles; later ones go to the routes registered before it, or the network. */
  readonly times?: number;
}

/** A URL pattern narrowed to one HTTP method. */
export interface RouteMatcher {
  /** The HTTP method to match, case-insensitive: `'POST'` and `'post'` are the same. */
  readonly method: string;
  /**
   * The URL pattern: a string using the same grammar as a plain `route`
   * pattern, or a `RegExp`. `route`, `waitForResponse`, and `waitForRequest`
   * match requests against it; `unroute` compares it structurally.
   */
  readonly url: string | RegExp;
}

/** Browser response returned by `route.fetch()` and `context.waitForResponse()`. */
export type { WebResponse } from '@e2e-dev/core/engine';

export interface CookieFields {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
  /** Unix timestamp in whole seconds. */
  expires?: number;
  /** HttpOnly flag. */
  httpOnly?: boolean;
  /** Secure flag. */
  secure?: boolean;
  /** SameSite attribute. */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** `url`, or `domain` with an optional `path`, never both. */
export type Cookie = CookieFields &
  (
    | { url: string; domain?: never; path?: never }
    | { url?: never; domain: string; path?: string }
  );

/** Cookie filters are combined; strings match exactly, RegExp matches the field. */
export interface CookieFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

/** The operations shared by all tabs on a web context. */
export interface BrowserMembers {
  /**
   * Adds a script every document runs before the page's own, from the next
   * navigation on: JavaScript source, a `{ path }` relative to the project
   * root, or a function.
   */
  addInitScript(script: string | { path: string } | (() => unknown)): Promise<void>;
  /** Adds an init script function called with one JSON argument. */
  addInitScript<Arg extends JsonValue>(script: (arg: Arg) => unknown, arg: Arg): Promise<void>;
  /** Adds an attempt-scoped network route, optionally narrowed to one HTTP method and limited to `times` requests. */
  route(
    pattern: string | RegExp | RouteMatcher,
    handler: (route: WebRoute) => void | Promise<void>,
    options?: RouteOptions,
  ): Promise<void>;
  /**
   * Records the page requests that match `pattern` (every request when
   * omitted) from every tab, without intercepting them, so a test can wait
   * for one after an action, read the history, and count calls.
   */
  trackRequests(pattern?: TrackRequestsPattern, options?: TrackRequestsOptions): Promise<RequestTracker>;
  /**
   * Removes the routes registered with the same pattern: the same string or
   * `RegExp` source and flags, and the same method for a `{ method, url }`
   * pattern. It does not URL-match registered routes.
   */
  unroute(pattern: string | RegExp | RouteMatcher): Promise<void>;
  /** Removes all routes registered on this context, preserving the configured headers. */
  unrouteAll(): Promise<void>;
  /**
   * Waits for a response in any tab matching a URL pattern, a
   * `{ method, url }` matcher, or a predicate. The predicate runs per response
   * until one returns or resolves to a truthy value; throwing fails the wait
   * with the predicate's own error.
   */
  waitForResponse(
    pattern: string | RegExp | RouteMatcher | ((response: PageResponse) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<PageResponse>;
  /**
   * Waits for a request from any tab matching a URL pattern, a
   * `{ method, url }` matcher, or a predicate, and resolves when the page sends
   * it before any response arrives. Predicate matching and errors work the
   * same way as in `waitForResponse`.
   */
  waitForRequest(
    pattern: string | RegExp | RouteMatcher | ((request: WebRequest) => boolean | Promise<boolean>),
    options?: { timeout?: number },
  ): Promise<WebRequest>;
  /**
   * Returns every cookie of the browser, or only those a request to `urls`
   * (one URL or several) would carry. A relative URL resolves against the
   * base URL.
   */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  /** Sets cookies after URL validation. */
  setCookies(cookies: readonly Cookie[]): Promise<void>;
  /** Removes matching cookies only; without filters removes every cookie, preserving other storage. */
  clearCookies(options?: CookieFilter): Promise<void>;
  /** Sets the viewport size. */
  setViewport(size: { width: number; height: number }): Promise<void>;
  /**
   * Emulates CSS media features on every open tab and every tab opened after
   * them, the app's own included, for the rest of the attempt: the page's `@media` rules and `matchMedia` both
   * read them. A feature left out keeps its value. Works before the first
   * navigation, so the page loads with them.
   */
  emulateMedia(media: WebMedia): Promise<void>;
  /**
   * Takes the browser offline or back online for the rest of the attempt:
   * every tab, every tab opened after, and the page's service workers.
   * Offline, a request that reaches the network fails as it does with no
   * connection, and `navigator.onLine` is `false`. A service worker can
   * still answer from its cache. Every attempt starts online.
   */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
  /** Registers an attempt-scoped dialog handler and returns an unsubscribe function. */
  onDialog(handler: DialogHandler): Promise<() => Promise<void>>;
  /** Runs a trigger and waits for its download, in whichever tab it starts. */
  waitForDownload(
    trigger: () => Promise<void>,
    options?: { timeout?: number },
  ): Promise<DownloadedFile>;
  /** Runs one trigger and waits for the requested number of completed downloads, in whichever tabs they start. */
  waitForDownloads(
    trigger: () => Promise<void>,
    options: { count: number; timeout?: number },
  ): Promise<readonly DownloadedFile[]>;
  /**
   * Controls time in the attempt's pages:
   * `Date`, timers, and `requestAnimationFrame` in every tab and frame, the
   * ones the app opens included. It covers the whole browser, survives
   * navigation, `app.open({ restart: true })`, and `context.storage.clear()`, and ends with the
   * attempt.
   */
  readonly clock: BrowserClock;
}

/** A saved download as `waitForDownload` and `waitForDownloads` return it: the absolute path of the file, and the name the app suggested. */
export interface DownloadedFile {
  readonly path: string;
  readonly suggestedFilename: string;
}

/** What `context.metadata` reads on a web target. */
export interface WebMetadata {
  /** The browser that is running, as it reports itself, also when reached through `connect` or a provider. */
  readonly browser: BrowserName;
  /** The running browser version, independent of any user agent override. */
  readonly version: string;
}
