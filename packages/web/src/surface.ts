import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, ElementHandle, Frame, FrameLocator, Locator, Page, Request, Route } from 'playwright-core';
import {
  callAborted,
  Deadline,
  EngineError,
  FIRST_SCREEN,
  OperationQueue,
  matchesText,
  raceAbort,
  rejectUnknownOptions,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  TestError,
  type EngineActions,
  type EngineArtifacts,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineKeyboard,
  type EngineNavigateOptions,
  type EngineObserveOptions,
  type EngineLaunchOptions,
  type EnginePointerActions,
  type EnginePressOptions,
  type EngineScreens,
  type EngineScreenshotOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineStepFactory,
  type EngineStorage,
  type EngineTypeOptions,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { AppOpenOptions } from '@e2e-dev/core';
import { unreachableReason } from '@e2e-dev/dom';
import { classifyActionError, classifyInputError, closedUnder, dispatchLocatorAction, dispatchPointerAction } from './actions.ts';
import { BrowserConnection, isBrowserName, type BrowserName } from './browser-connection.ts';
import { grantedPermissions, grantPermissions } from './permissions.ts';
import { pressCharacter, pressCharacterOn, requireCharacterPress } from './press-character.ts';
import { AttemptSession, type AttemptTab, type StorageState } from './attempt-session.ts';
import { createBrowser } from './browser.ts';
import type { WebExtension } from './fixtures.ts';
import { navigationEvent, screenHooks, urlResolver } from './page-members.ts';
import { screensOf } from './screens.ts';
import { storageOf } from './storage-state.ts';
import type { BrowserLease } from './provider.ts';
import { installAppLog } from './app-log.ts';
import { environmentFacts, TraceFeed } from './trace-feed.ts';
import { DialogRouter } from './dialogs.ts';
import { applyPostSteps, frameSelectors, projectExpression, type ProjectedLocator } from './locators.ts';
import { feedTrackedRequests } from './network.ts';
import { RequestTrackerHub } from './request-tracker.ts';
import { ROOT_NODE_ID } from './observation.ts';
import { frameProbe } from './frame-probe.ts';
import { probeMatches, withObservedFrame } from './observed-frame.ts';
import { captureObservation } from './observation-capture.ts';
import { maskOptions, secureFieldMasks } from './observe.ts';
import { clipOutsidePage, regionOptions } from './screenshot-region.ts';
import { SHOWN_SELECTOR } from './shown-selector.ts';
import { placeFrames, readFrame, scaledNode, type FrameRead, type FrameScale } from './frame-transform.ts';
import { withHiddenCaret } from './screenshot-caret.ts';
import { readThroughNavigation } from './navigation-reads.ts';
import { measureViewportIntersection } from './viewport-measure.ts';
import { withConnectionBudget, withOperationDeadline, type OperationBound } from './operation-budget.ts';
import { CLOSED_SHADOW_ROOTS_KEY } from './closed-shadow.ts';
import { installReaderScripts } from './document-scripts.ts';
import { scrollToEdge } from './scroll-to.ts';
import type { WebMedia } from './media.ts';
import { applyClockCall, readClockNow, type ClockCall } from './clock.ts';
import { locatedNode, prefersBase64Transfer, readSemanticsFunction, SECURE_FIELD_SELECTOR, type LocatedFrame, type RawNodeData } from '@e2e-dev/dom';
import { readSelector, takeReadsFunction } from './read-selector.ts';
import { httpCredentials, installConfiguredHeaders, configuredHeadersFor } from './protected-app.ts';
import { RefRegistry } from './refs.ts';
import { NO_PAGE_OPEN, type OpenPage, type TabTarget } from './tab-target.ts';
import { contextSettings, isPersistent, persistentContextLimit, type WebLaunchOptions } from './options.ts';
import type { WebWorker } from './worker.ts';
import {
  currentViewport,
  dispatchedInput,
  BackgroundHandlers,
  invalidState,
  isClassified,
  isPwTimeout,
  message,
  navigationStaleOr,
  performPointSwipe,
  pageScriptFailure,
  staleOr,
  translatePwError,
  traverseHistory,
} from './support.ts';

const CONTEXT_DEFAULT_TIMEOUT_MS = 30_000;

const OPEN_CLEANUP_MS = 30_000;

interface NavigationWatch {
  page?: Page;
  url?: string;
}

type RoutePredicate = (url: URL) => boolean;
type RouteHandler = (route: Route) => Promise<void>;

interface MeasurableFrame {
  evaluate(read: (element: Element) => FrameRead): Promise<FrameRead>;
}

interface StoredRoute {
  readonly predicate: RoutePredicate;
  readonly handler: RouteHandler;
}

async function readCandidates(reading: Locator, token: string, target: ElementHandle<Element> | undefined, pin: boolean) {
  if (target === undefined && !pin) {
    return { handles: null, taken: await reading.evaluateAll(takeReadsFunction, { token }) };
  }
  const handles = target === undefined ? await reading.elementHandles() as ElementHandle<Element>[] : await probeMatches(target, reading);
  const first = handles[0];
  const taken = first === undefined ? [] : await first.evaluate(takeReadsFunction, { token, elements: handles });
  return { handles, taken };
}

function candidateFilter({ displayValue, name }: ProjectedLocator): ((raw: RawNodeData) => boolean) | null {
  if (displayValue !== null) return (raw) => matchesText(raw.value ?? '', displayValue);
  if (name !== null) return (raw) => raw.labels !== null && raw.labels.some((label) => matchesText(label, name));
  return null;
}

type DocumentSetup = { readonly script: string } | { readonly clock: ClockCall };

const WEB_ACTIONS: EngineActions = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'], modifiers: true, position: true };

const WEB_POINTER_ACTIONS: EnginePointerActions = { kinds: POINTER_ACTION_KINDS };

export const PLAYWRIGHT_SURFACE = Symbol('e2e.web.surface');

export class PlaywrightSurface implements EngineSessionHandle<WebExtension> {
  get baseUrl(): string { return this.worker.app.base.href; }

  readonly actions = WEB_ACTIONS;
  readonly pointerActions = WEB_POINTER_ACTIONS;
  readonly domClasses = true;
  readonly logs = true;
  readonly errors = true;
  readonly keyboard: EngineKeyboard = {
    type: (options, call) => this.typeText(options, call),
    press: (options, call) => this.pressKey(options, call),
  };
  readonly screens: Required<EngineScreens> = screensOf(this);
  readonly storage?: EngineStorage;
  readonly artifacts: EngineArtifacts = {
    screenshot: (options, call) => this.screenshot(options, call),
    startVideo: (call) => this.guard(call, 'video', (current) => this.requireSession().startVideo(current.signal)),
    stopVideo: (call) => this.requireSession().collectVideo(call),
  };
  readonly handlers: BackgroundHandlers;
  readonly dialogs: DialogRouter;
  readonly requestTrackers: RequestTrackerHub;
  readonly browserName: BrowserName;
  readonly testIdAttribute: string;
  private readonly attemptId: string;
  private session: AttemptSession | undefined;
  private lease: BrowserLease | undefined;
  private dedicated: BrowserConnection | undefined;
  private readonly leaseLog: ((line: string) => void) | undefined;
  private disposed = false;
  private readonly documentSetup: DocumentSetup[];
  private readonly clockState = { used: false };
  private readonly navigations = new Set<NavigationWatch>();
  private readonly trace: TraceFeed | undefined;
  private readonly networkTraces = new Map<BrowserContext, ReturnType<typeof installAppLog>>();
  private readonly routes: StoredRoute[] = [];
  readonly emit: (event: EngineEvent) => void;
  private captureDeviceScaleFactor: number | undefined;

  private constructor(readonly worker: WebWorker, options: EngineLaunchOptions<WebLaunchOptions>, readonly dir: string) {
    const { settings } = worker;
    this.browserName = settings.browserName;
    this.testIdAttribute = settings.testIdAttribute;
    this.attemptId = options.id ?? randomUUID();
    this.handlers = new BackgroundHandlers((error) => this.emit({ type: 'error', error }));
    this.dialogs = new DialogRouter(this.handlers);
    this.requestTrackers = new RequestTrackerHub(this.handlers);
    this.documentSetup = worker.configuredInitScripts().map((script) => ({ script }));
    const onEvent = options.onEvent;
    this.emit = (event) => {
      try {
        onEvent?.(event);
      } catch {
      }
    };
    this.leaseLog = onEvent === undefined ? undefined : (line) => this.emit({ type: 'notice', message: line });
    if (!isPersistent(settings)) this.storage = storageOf(this);
    this.trace = options.traced === true
      ? new TraceFeed((snapshot) => this.emit({ type: 'snapshot', snapshot }), (screen) => this.openTarget(screen), { testIdAttribute: this.testIdAttribute, site: worker.app.site, base64Transfer: prefersBase64Transfer(this.browserName) })
      : undefined;
  }

  static async open(worker: WebWorker, options: EngineLaunchOptions<WebLaunchOptions>): Promise<PlaywrightSurface> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'e2e-web-'));
    const handle = new PlaywrightSurface(worker, options, dir);
    try {
      worker.begin(handle);
      await handle.start(options);
    } catch (cause) {
      await handle.dispose({ signal: AbortSignal.timeout(OPEN_CLEANUP_MS) }).catch(() => undefined);
      throw cause;
    }
    return handle;
  }

  private async start(options: EngineLaunchOptions<WebLaunchOptions>): Promise<void> {
    const { worker } = this;
    const { app } = worker;
    const settings = contextSettings(worker.settings, options.overrides);
    this.captureDeviceScaleFactor = settings.viewport === null ? undefined : (settings.deviceScaleFactor ?? 1);
    if (settings.dedicatedProcess) this.dedicated = new BrowserConnection();
    const credentials = app.basicAuth === undefined ? undefined : httpCredentials(app.basicAuth, worker.credentialScope, this.browserName);
    const persistent = await worker.persistentBinding(this.attemptId, options.signal, this.leaseLog);
    this.lease = persistent?.lease;
    const { permissions } = app;
    const granted = grantedPermissions(this.browserName, permissions);
    const { documentSetup, routes, dialogs, clockState } = this;
    const session = new AttemptSession({
      videoDir: this.dir,
      viewport: settings.viewport,
      screencast: settings.screencast,
      media: settings.media,
      acquire: (signal) => worker.acquireBrowser(signal, this.dedicated),
      contextOptions: {
        viewport: settings.viewport,
        ...(settings.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: settings.deviceScaleFactor }),
        acceptDownloads: true,
        ...(credentials === undefined ? {} : { httpCredentials: credentials }),
        ...(settings.userAgent === undefined ? {} : { userAgent: settings.userAgent }),
        ...(settings.locale === undefined ? {} : { locale: settings.locale }),
        ...(settings.timezoneId === undefined ? {} : { timezoneId: settings.timezoneId }),
        ...settings.media,
        ...(settings.headers === undefined ? {} : { serviceWorkers: 'block' as const }),
      },
      configure: async (target) => {
        await installReaderScripts(target);
        for (const setup of documentSetup) {
          if ('script' in setup) await target.addInitScript(setup.script);
          else await applyClockCall(target.clock, setup.clock);
        }
        target.setDefaultTimeout(CONTEXT_DEFAULT_TIMEOUT_MS);
        target.on('dialog', (dialog) => { void dialogs.dispatch(dialog); });
        const network = installAppLog(
          target,
          this.emit,
          {
            ownNavigation: (page) => this.navigates(page),
            testPage: () => this.openPage(),
            leftOut: (page) => session.isLeftOut(page),
            withScreen: (page, kind, chars, deliver) => { session.withScreen(page, kind, chars, deliver); },
          },
          this.browserName,
          { traced: this.trace !== undefined },
        );
        this.networkTraces.set(target, network);
        const untracked = this.requestTrackers.addSource(() => feedTrackedRequests(target, this.requestTrackers, (page) => session.isLeftOut(page)));
        target.on('close', () => {
          this.networkTraces.delete(target);
          void network.flush(AbortSignal.abort());
          untracked();
        });
        await installConfiguredHeaders(target, worker.credentialScope, settings.headers);
        if (granted.length > 0) await grantPermissions(target, granted, permissions === 'all');
        for (const stored of Array.from(routes)) {
          await target.route(stored.predicate, stored.handler);
          if (!routes.includes(stored)) await target.unroute(stored.predicate, stored.handler).catch(() => undefined);
        }
      },
      clockUsed: () => clockState.used,
      ...(persistent === undefined ? {} : { persistent }),
      record: this.lease !== undefined || !worker.shares(this) ? worker.leases?.recorder(this.attemptId, () => this.leaseInUse()) : undefined,
    });
    this.session = session;
    await session.start(options.signal);
  }

  private leaseInUse(): BrowserLease | undefined {
    return this.lease ?? this.worker.leases?.sharedLease();
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const session = this.session;
    this.session = undefined;
    const lease = this.lease;
    this.lease = undefined;
    this.requestTrackers.dispose();
    try {
      if (session !== undefined) await session.close(options.signal);
    } finally {
      this.networkTraces.clear();
      try {
        if (this.dedicated) await raceAbort(this.dedicated.dispose(), options.signal, 'closing the dedicated browser');
        if (lease !== undefined) await this.worker.leases?.releaseLease(lease, options.signal, this.leaseLog);
      } finally {
        this.worker.forget(this);
        await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async flush(call: EngineCall): Promise<void> {
    await this.handlers.flush(call);
    await Promise.all([...this.networkTraces.values()].map((trace) => trace.flush(call.signal)));
  }

  async info(call: EngineCall): Promise<Readonly<Record<string, string>>> {
    let identity: { name: string; version: string } | undefined;
    try {
      identity = this.browserIdentity();
    } catch {
      identity = undefined;
    }
    return environmentFacts(identity, this.openPage(), call.signal);
  }

  extend(step: EngineStepFactory): WebExtension {
    const resolveUrl = urlResolver(this.worker.app);
    const { members, metadata } = createBrowser(this, step, resolveUrl);
    Object.defineProperty(members, PLAYWRIGHT_SURFACE, { value: this });
    return {
      context: members,
      metadata,
      app: { get baseUrl() { return resolveUrl('').replace(/\/$/, ''); } },
      ...screenHooks(this, resolveUrl),
    };
  }

  requireSession(): AttemptSession {
    if (this.session === undefined) throw invalidState('the context this browser belongs to has closed');
    return this.session;
  }

  async addInitScript(source: string): Promise<void> {
    const context = this.requireContext();
    this.documentSetup.push({ script: source });
    await context.addInitScript(source);
  }

  async clock(call: ClockCall): Promise<void> {
    const setup = this.documentSetup;
    const { clock } = this.requireContext();
    this.clockState.used = true;
    try {
      await applyClockCall(clock, call);
    } finally {
      setup.push({ clock: call });
    }
  }

  async clockNow(): Promise<number | undefined> {
    const frames = this.requireContext().pages().flatMap((page) => page.frames());
    const times = await Promise.all(frames.map((frame) => frame.evaluate(readClockNow).catch(() => undefined)));
    const read = times.filter((time) => typeof time === 'number');
    return read.length === 0 ? undefined : Math.max(...read);
  }

  async route(predicate: RoutePredicate, handler: RouteHandler): Promise<void> {
    const context = this.requireContext();
    this.routes.push({ predicate, handler });
    await context.route(predicate, handler);
  }

  configuredHeaders(url: string): Readonly<Record<string, string>> | undefined {
    return configuredHeadersFor(url, this.worker.credentialScope, this.worker.settings.headers);
  }

  projectPath(file: string): string {
    return path.resolve(this.worker.projectRoot, file);
  }

  async unroute(predicate: RoutePredicate, handler: RouteHandler): Promise<void> {
    const context = this.requireContext();
    const index = this.routes.findIndex(
      (stored) => stored.predicate === predicate && stored.handler === handler,
    );
    if (index !== -1) this.routes.splice(index, 1);
    await context.unroute(predicate, handler);
  }

  async detachRoute(predicate: RoutePredicate, handler: RouteHandler): Promise<void> {
    const index = this.routes.findIndex((stored) => stored.predicate === predicate && stored.handler === handler);
    if (index !== -1) this.routes.splice(index, 1);
    try {
      await this.session?.current().context.unroute(predicate, handler);
    } catch {
    }
  }

  private openPage(): Page | undefined {
    return this.openTarget(undefined)?.page;
  }

  private openTarget(screen: string | undefined): TabTarget | undefined {
    try {
      return this.session?.target(screen);
    } catch {
      return undefined;
    }
  }

  async targetOf(operation: EngineCall, options: OpenPage = {}): Promise<TabTarget> {
    const target = await this.requireSession().readyTarget(operation.screenId, options, operation.signal);
    target.checkpoint(operation.signal, 'tab setup')();
    return target;
  }

  onTab<T>(operation: EngineCall, work: (tab: TabTarget) => Promise<T>): Promise<T> {
    const { target, ready } = this.requireSession().resolved(operation.screenId);
    if (ready === undefined) return work(target);
    return ready.then(() => {
      target.checkpoint(operation.signal, 'tab setup')();
      return work(target);
    });
  }

  requirePage(): Page {
    const page = this.requireSession().current().page;
    if (page === null || page.isClosed()) throw invalidState(NO_PAGE_OPEN);
    return page;
  }

  requireContext(): BrowserContext {
    return this.requireSession().current().context;
  }

  ensurePage(): Promise<Page> {
    return this.requireSession().ensurePage();
  }

  setViewport(size: { readonly width: number; readonly height: number }): Promise<void> {
    return this.requireSession().setViewport(size);
  }

  emulateMedia(media: WebMedia): Promise<void> {
    return this.requireSession().emulateMedia(media);
  }

  setOffline(offline: boolean): Promise<void> {
    return this.requireSession().setOffline(offline);
  }

  async guard<T>(
    operation: EngineCall,
    label: string,
    fn: (operation: EngineCall) => Promise<T>,
    translate: (cause: unknown, label: string) => Error = translatePwError,
    bound: OperationBound = 'deadline',
  ): Promise<T> {
    try {
      return this.session === undefined
        ? await withOperationDeadline(operation, label, (remaining) => fn({ ...operation, ...remaining() }), bound)
        : await this.session.run(operation, label, fn, bound);
    } catch (cause) {
      throw translate(cause, label);
    }
  }

  navigate(options: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const run = (current: EngineCall) => this.navigateTab(options, current);
    return operation.screenId === undefined || operation.screenId === FIRST_SCREEN ? this.mutate(operation, 'navigation', run) : run(operation);
  }

  private async navigateTab({ url, options }: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const waitUntil = navigationEvent(options);
    const resolved = urlResolver(this.worker.app)(url);
    await this.acted(operation, this.guard(operation, 'navigation', (currentOperation) =>
      this.navigating(currentOperation, (page) => page.goto(resolved, { waitUntil, timeout: currentOperation.timeoutMs }), { openPage: true }),
    ));
  }

  back(operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'navigation', (currentOperation) =>
      this.navigating(currentOperation, (page) => traverseHistory(page, 'back', this.browserName, currentOperation)),
    ));
  }

  browserIdentity(): { readonly name: BrowserName; readonly version: string } {
    const { browser } = this.requireSession().current();
    const name = browser.browserType().name();
    if (!isBrowserName(name)) {
      throw new EngineError('ENGINE_FAILURE', `the driver reported an unknown browser "${name}"`, { retryable: false });
    }
    return { name, version: browser.version() };
  }

  resize(size: ViewportSize, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'resize', async (currentOperation) => {
      await this.setViewport(size);
      if (currentOperation.signal.aborted) throw callAborted(currentOperation.signal, 'resize');
      if (operation.screenId !== undefined) await this.targetOf(currentOperation);
    }));
  }

  async navigating(operation: EngineCall, work: (page: Page) => Promise<unknown>, options: OpenPage = {}): Promise<void> {
    const watch: NavigationWatch = {};
    let uncommitted: AttemptTab | undefined;
    const run = async ({ page, tab }: TabTarget): Promise<void> => {
      watch.page = page;
      if (options.openPage && tab.needsNavigation) uncommitted = tab;
      await work(page);
      if (uncommitted !== undefined) {
        operation.signal.throwIfAborted();
        uncommitted.needsNavigation = false;
        uncommitted = undefined;
      }
    };
    this.navigations.add(watch);
    try {
      await (options.openPage === true ? this.targetOf(operation, options).then(run) : this.onTab(operation, run));
    } catch (cause) {
      if (isClassified(cause) || isPwTimeout(cause)) throw cause;
      const failed = (reason: string) => new TestError('ACTION_FAILED', `navigation failed: ${reason}: ${message(cause)}`, { cause });
      if (watch.url !== undefined) throw failed(`a route aborted the request for ${watch.url}`);
      if (this.session?.navigatedOffline() === true) throw failed("the browser is offline (context.setNetwork('offline'))");
      if (/^page\.goto: (?:NS_BINDING_ABORTED\b|Aborted: 204 No Content|Download is starting)/.test(message(cause))) {
        throw new TestError('ACTION_FAILED', `navigation failed: ${message(cause)}`, { cause });
      }
      if (options.openPage === true) {
        const unreachable = unreachableReason(cause);
        if (unreachable !== undefined) throw new EngineError('APP_UNREACHABLE', unreachable, { retryable: false, cause });
      }
      throw cause;
    } finally {
      this.navigations.delete(watch);
      if (uncommitted !== undefined) await this.session?.closeTab(uncommitted).catch(() => undefined);
    }
  }

  private navigates(page: Page): boolean {
    for (const watch of this.navigations) if (watch.page === page) return true;
    return false;
  }

  noteRouteAbort(request: Request): void {
    if (this.navigations.size === 0 || !request.isNavigationRequest()) return;
    const frame = frameOf(request);
    if (frame === undefined) return;
    for (const watch of this.navigations) {
      if (watch.page?.mainFrame() === frame) watch.url ??= request.url();
    }
  }

  async acted<T>(operation: EngineCall, work: Promise<T>): Promise<T> {
    const result = await work;
    await this.trace?.screenAfterAction(operation);
    return result;
  }

  private readonly lifecycle = new OperationQueue();

  mutate(call: EngineCall, label: string, work: (current: EngineCall) => Promise<void>): Promise<void> {
    return withConnectionBudget(call, label, (remaining) =>
      this.lifecycle.run(() => work({ ...call, ...remaining() }), remaining().signal),
    );
  }

  openApp(options: AppOpenOptions | undefined, call: EngineCall): Promise<void> {
    return this.mutate(call, 'app.open', async (current) => {
      rejectUnknownOptions('app.open', options, ['restart']);
      const session = this.requireSession();
      const first = session.openTabs().find((tab) => session.isFirst(tab) && session.isOpen(tab));
      if (!options?.restart && first !== undefined && !first.needsNavigation) {
        if (first !== session.shownTab()) await this.guard(current, 'tab', () => session.showTab(first));
        return;
      }
      const url = this.baseUrl;
      const deadline = new Deadline(current.timeoutMs);
      if (options?.restart) await this.closeTabs(current);
      else if (first?.needsNavigation) await this.guard(current, 'tab', () => session.closeTab(first));
      await this.navigateTab({ url }, { ...current, screenId: FIRST_SCREEN, timeoutMs: deadline.remaining() });
    });
  }

  closeApp(operation: EngineCall): Promise<void> {
    return this.mutate(operation, 'close', (current) => this.closeTabs(current));
  }

  private async closeTabs(operation: EngineCall): Promise<void> {
    return this.guard(operation, 'close', () => this.requireSession().closeTabs(), translatePwError, 'mutation');
  }

  reset(operation: EngineCall): Promise<void> {
    if (isPersistent(this.worker.settings)) return Promise.reject(persistentContextLimit(this.worker.settings));
    return this.mutate(operation, 'state reset', (current) => this.replaceStorage(undefined, current));
  }

  replaceStorage(state: StorageState | undefined, operation: EngineCall): Promise<void> {
    return this.guard(operation, 'state replacement', (current) => this.requireSession().replace(state, current), translatePwError, 'mutation');
  }

  measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    return this.guard(operation, 'measure viewport intersection', (currentOperation) => this.readingTab(currentOperation, async (tab) => {
      const target = await tab.refs.lookup(ref);
      let element: ElementHandle;
      if (target.kind === 'element') {
        element = target.element;
      } else {
        const handles = await target.locator.elementHandles();
        if (handles.length !== 1) {
          for (const handle of handles) void handle.dispose().catch(() => undefined);
          throw new EngineError('NODE_STALE', `node reference ${ref.id} no longer matches one element`, { retryable: true });
        }
        element = handles[0]!;
      }
      try {
        currentOperation.signal.throwIfAborted();
        const measured = await element.evaluate(measureViewportIntersection);
        if (measured === 'detached') throw new EngineError('NODE_STALE', 'node is detached; locate it again', { retryable: true });
        if (measured === 'unsupported') {
          throw new EngineError('UNSUPPORTED_CAPABILITY', 'the browser has no IntersectionObserver to measure the viewport with', {
            retryable: false,
          });
        }
        return measured;
      } finally {
        if (target.kind === 'locator') void element.dispose().catch(() => undefined);
      }
    }), navigationStaleOr);
  }

  locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    return this.guard(
      operation,
      'locate',
      (currentOperation) => this.readingTab(currentOperation, async (tab) => {
        const probe = frameProbe(expression);
        if (probe !== undefined) {
          if (probe.path.some((selector) => selector.includes(' >>> '))) return [];
          return await withObservedFrame(tab, this.worker.app.site, probe.id, probe.selectors, async (target, frames) => {
            const hidden = await Promise.all(frames.map((frame) => frame.evaluate(readSemanticsFunction<{ kind: 'hidden' }>, {
              testIdAttribute: this.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'hidden' as const },
            })));
            const geometry = await this.frameGeometry(frames, hidden.some(Boolean));
            const matches = await this.locateNow(tab, probe.source, currentOperation, { target, ...geometry });
            return matches.map((node) => ({ ...node, framePath: probe.path }));
          }) ?? [];
        }
        try {
          return await this.locateNow(tab, expression, currentOperation);
        } catch (cause) {
          throw (await pageScriptFailure(frameScope(tab.page, expression), cause, 'locate', currentOperation.timeoutMs)) ?? cause;
        }
      }),
      staleOr,
    );
  }

  private readingTab<T>(operation: EngineCall, read: (tab: TabTarget) => Promise<T>): Promise<T> {
    return this.onTab(operation, async (tab) => {
      try {
        return await read(tab);
      } catch (cause) {
        if (tab.closed()) throw new EngineError('NODE_STALE', 'the tab closed while it was read', { retryable: true, cause });
        throw cause;
      }
    });
  }

  private async matchNow(page: Page, expression: LocatorExpression, hidden: boolean, target: ElementHandle<Element> | undefined) {
    const projected = projectExpression(page, expression, { testIdAttribute: this.testIdAttribute, frameHidden: hidden });
    const predicate = candidateFilter(projected);
    const read = readSelector({ testIdAttribute: this.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR });
    const reading = projected.locator.locator(read.selector);
    const { handles, taken } = await readCandidates(reading, read.token, target, predicate !== null);
    const release = (): void => {
      for (const handle of handles ?? []) void handle.dispose().catch(() => undefined);
    };
    const reads = taken
      .filter((raw) => raw !== null)
      .map((raw) => (hidden ? { ...raw, states: { ...raw.states, hidden: true } } : raw));
    if (reads.length !== taken.length) {
      release();
      throw new TestError(
        'INVALID_LOCATOR',
        'a selector that captures with * (*css=article >> text=Hello) is not supported: use filter({ has }) instead',
      );
    }
    const candidates = reads.flatMap((raw, index) => (projected.visible && raw.states.hidden ? [] : [{ raw, index }]));
    const matches =
      predicate === null
        ? candidates
        : await applyPostSteps(
            candidates.filter(({ raw }) => predicate(raw)),
            projected.steps,
            async ({ index }, options) => {
              const filtered = projected.locator.nth(index).filter(options);
              if (target === undefined) return (await filtered.count()) > 0;
              const hits = await probeMatches(target, filtered);
              try {
                return hits.length === 1 && await hits[0]!.evaluate((hit, selected) => hit === selected, handles![index]!);
              } finally {
                for (const hit of hits) void hit.dispose().catch(() => undefined);
              }
            },
          );
    return { projected, handles, reads, matches, release };
  }

  private async locateNow(
    tab: TabTarget,
    expression: LocatorExpression,
    currentOperation: EngineCall,
    observed?: { target: ElementHandle<Element>; box: LocatedFrame; scale?: FrameScale; hidden: boolean },
  ): Promise<readonly SemanticNode[]> {
    const { refs, page } = tab;
    const frame = observed ?? await this.frameOf(page, expression);
    const { projected, handles, reads, matches, release: releaseHandles } = await this.matchNow(page, expression, frame.hidden, observed?.target);
    if (observed !== undefined && handles !== null && matches.length > 0) {
      const elements = matches.map(({ index }) => handles[index]!);
      const found = await observed.target.evaluate((target, hits) => hits.includes(target), elements).catch((cause: unknown) => {
        releaseHandles();
        throw cause;
      });
      if (!found) {
        releaseHandles();
        return [];
      }
    }
    if (currentOperation.signal.aborted) {
      releaseHandles();
      throw callAborted(currentOperation.signal, 'locate');
    }
    try { tab.check(); } catch (cause) {
      releaseHandles();
      throw cause;
    }
    if (handles !== null) {
      const kept = new Set(matches.map(({ index }) => index));
      for (const [index, handle] of handles.entries()) {
        if (!kept.has(index)) void handle.dispose().catch(() => undefined);
      }
    }
    return matches.map(({ raw, index }) => {
      const pinned = handles?.[index];
      const locator = reads.length === 1 ? projected.locator : projected.locator.nth(index);
      const rematch = async (frameHidden: boolean): Promise<boolean> => {
        const again = await this.matchNow(page, expression, frameHidden, observed?.target);
        try {
          const [only] = again.matches;
          const handle = only === undefined ? undefined : again.handles?.[only.index];
          return again.matches.length === 1 && handle !== undefined && await handle.evaluate((node, kept) => node === kept, pinned);
        } finally {
          again.release();
        }
      };
      const id = refs.storeLocated(
        pinned === undefined ? { kind: 'locator', locator } : { kind: 'element', element: pinned, rematch },
      );
      const { scale } = frame;
      return locatedNode({ id, revision: '' }, scaledNode(raw, scale), frame.box);
    });
  }

  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(
      operation,
      action.kind,
      (currentOperation) => this.onTab(currentOperation, async (tab) => {
        const { refs, page } = tab;
        if (action.kind === 'swipe' && ref.id === ROOT_NODE_ID) {
          tab.requireObservation();
          const viewport = await currentViewport(page);
          return performPointSwipe(page, { x: viewport.width / 2, y: viewport.height / 2 }, action.direction, action.distance, currentOperation.signal);
        }
        if (action.kind === 'scrollTo' && ref.id === ROOT_NODE_ID) {
          tab.requireObservation();
          return scrollToEdge(page, undefined, action.edge, currentOperation);
        }
        const character = action.kind === 'press' ? requireCharacterPress(action.key, this.browserName) : undefined;
        const target = await refs.lookup(ref);
        currentOperation.signal.throwIfAborted();
        try {
          if (character === undefined) await dispatchLocatorAction(target, action, currentOperation, (other) => refs.lookup(other));
          else await pressCharacterOn(target, page, character, currentOperation, tab.checkpoint(currentOperation.signal, action.kind));
        } catch (cause) {
          if (action.kind !== 'check' && action.kind !== 'uncheck' && dispatchedInput(cause) && tab.closed()) return;
          throw cause;
        }
      }),
      (cause) => classifyActionError(cause, action),
    ));
  }

  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, `${action.kind} at point`, (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      let sent = false;
      try {
        await dispatchPointerAction(tab.page, point, action, currentOperation.signal, () => {
          sent = !tab.page.isClosed();
        });
      } catch (cause) {
        if (!sent || isClassified(cause) || currentOperation.signal.aborted) throw cause;
        if (await closedUnder(tab.page, cause, currentOperation.timeoutMs, currentOperation.signal) && tab.closed()) return;
        throw cause;
      }
    }), classifyInputError));
  }

  private typeText({ text, replace }: EngineTypeOptions, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'keyboard.type', (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      const checkpoint = tab.checkpoint(currentOperation.signal, 'keyboard.type');
      const { page } = tab;
      await this.requireEditableFocus(page, replace === true);
      checkpoint();
      if (replace === true) {
        await page.keyboard.press('ControlOrMeta+A');
        checkpoint();
        await page.keyboard.press('Delete');
        checkpoint();
      }
      await page.keyboard.type(text);
    }), classifyInputError));
  }

  private pressKey({ key: name, modifiers = [] }: EnginePressOptions, operation: EngineCall): Promise<void> {
    const key = [...modifiers, name].join('+');
    return this.acted(operation, this.guard(operation, 'keyboard.press', (currentOperation) => this.onTab(currentOperation, async (tab) => {
      tab.requireObservation();
      const character = requireCharacterPress(key, this.browserName);
      const { page } = tab;
      return character === undefined ? page.keyboard.press(key) : pressCharacter(page, character, tab.checkpoint(currentOperation.signal, 'keyboard.press'));
    }), classifyInputError));
  }

  private async requireEditableFocus(page: Page, replacing: boolean): Promise<void> {
    const editable = await Promise.all(
      page.frames().map((frame) =>
        frame
          .evaluate(({ key, clearing }) => {
            const recorded = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for(key)];
            let active = document.activeElement;
            while (active !== null) {
              const root = active.shadowRoot ?? recorded?.get(active);
              const leaf = root?.activeElement;
              if (leaf === undefined || leaf === null) break;
              active = leaf;
            }
            if (active === null) return false;
            if (active === document.body || active === document.documentElement) return active instanceof HTMLElement && active.isContentEditable && document.hasFocus();
            if (active instanceof HTMLInputElement) {
              return !active.disabled && !active.readOnly && (!clearing || !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color'].includes(active.type));
            }
            if (active instanceof HTMLTextAreaElement) return !active.disabled && !active.readOnly;
            if (active instanceof HTMLSelectElement || active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement) return !clearing;
            if (active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement) return false;
            return true;
          }, { key: CLOSED_SHADOW_ROOTS_KEY, clearing: replacing })
          .catch(() => false),
      ),
    );
    if (!editable.some(Boolean)) {
      throw new EngineError(
        'NOT_ACTIONABLE',
        'nothing that takes keystrokes has focus: the typed text would reach no field. Tap the field first, or type into a listed input by id.',
        { retryable: false },
      );
    }
  }

  private async frameOf(page: Page, expression: LocatorExpression): Promise<{ box: LocatedFrame; scale?: FrameScale; hidden: boolean }> {
    let scope: Page | FrameLocator = page;
    const elements: Locator[] = [];
    let hidden = false;
    for (const selector of frameSelectors(expression)) {
      let count: number;
      try {
        count = await scope.locator(selector).count();
        if (count === 1 && !hidden) hidden = (await scope.locator(selector).locator(SHOWN_SELECTOR).count()) === 0;
      } catch (cause) {
        throw translatePwError(cause, 'frame resolution');
      }
      if (count === 0) {
        throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${selector}`, {
          retryable: true,
        });
      }
      if (count > 1) {
        throw new EngineError('FRAME_AMBIGUOUS', `${count} frames match ${selector}`, {
          retryable: false,
        });
      }
      elements.push(scope.locator(selector));
      scope = scope.frameLocator(selector);
    }
    return this.frameGeometry(elements, hidden);
  }

  private async frameGeometry(elements: readonly MeasurableFrame[], hidden: boolean): Promise<{ box: LocatedFrame; scale?: FrameScale; hidden: boolean }> {
    try {
      const frames = await Promise.all(elements.map((element) => element.evaluate(readFrame)));
      return { ...placeFrames(frames), hidden };
    } catch (cause) {
      throw translatePwError(cause, 'frame resolution');
    }
  }

  private screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    return this.guard(operation, 'screenshot', (currentOperation) => this.onTab(currentOperation, ({ page }) => {
      return readThroughNavigation(page, currentOperation, 'screenshot', async (deadline) => {
        try {
          const masks = await secureFieldMasks(page);
          const png = await withHiddenCaret(page, () => page.screenshot({
            timeout: Math.max(1, deadline.remaining()),
            caret: 'initial',
            ...regionOptions(options),
            ...maskOptions(masks),
          }));
          return new Blob([new Uint8Array(png)], { type: 'image/png' });
        } catch (cause) {
          throw clipOutsidePage(cause, options) ?? cause;
        }
      });
    }));
  }

  observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    return this.guard(
      operation,
      'observe',
      (currentOperation) => this.readingTab(currentOperation, (tab) => tab.observeInTurn(currentOperation, (turn) => this.captureInTurn(tab, turn, options))),
      navigationStaleOr,
    );
  }

  private async captureInTurn(
    tab: TabTarget,
    operation: EngineCall,
    options: EngineObserveOptions | undefined,
  ): Promise<EngineSnapshot> {
    const { refs, page } = tab;
    const capture = refs.beginCapture();
    const captured = await captureObservation(page, refs, {
      testIdAttribute: this.testIdAttribute,
      site: this.worker.app.site,
      base64Transfer: prefersBase64Transfer(this.browserName),
      deviceScaleFactor: this.captureDeviceScaleFactor,
    }, operation, options);
    const { snapshot, generation } = captured;
    try {
      if (operation.signal.aborted) throw callAborted(operation.signal, 'observe');
      tab.check();
      refs.publish(capture, captured);
      tab.observed();
      return withScreens(snapshot, this.requireSession(), tab.tab);
    } catch (cause) {
      RefRegistry.dispose(generation);
      throw cause;
    }
  }
}

function frameScope(page: Page, expression: LocatorExpression): Page | FrameLocator {
  let scope: Page | FrameLocator = page;
  for (const selector of frameSelectors(expression)) scope = scope.frameLocator(selector);
  return scope;
}

function withScreens(snapshot: EngineSnapshot, session: AttemptSession, observed: AttemptTab): EngineSnapshot {
  const open = session.openTabs().filter((tab) => session.isOpen(tab));
  const active = open.indexOf(observed);
  return open.length >= 2 && active >= 0 ? { ...snapshot, screens: { count: open.length, active } } : snapshot;
}

function frameOf(request: Request): Frame | undefined {
  try {
    return request.frame();
  } catch {
    return undefined;
  }
}
