import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { CdpPage } from '../../src/chromium/page.ts';
import { call, openHandle, startWorker, testPage, type AnyWorker, type TestPage } from '../helpers/harness.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';

const operation = call({ timeoutMs: 5_000 });
const HIDDEN = 'rgba(0, 0, 0, 0)';
const VISIBLE = {
  plain: 'rgb(0, 0, 0)',
  notes: 'rgb(0, 0, 0)',
  secret: 'rgb(0, 0, 0)',
  editor: 'rgb(0, 0, 0)',
  leaf: 'rgb(255, 0, 0)',
  shadowed: 'rgb(255, 0, 0)',
  nested: 'rgb(0, 0, 0)',
  framed: 'rgb(0, 0, 0)',
};

let app: FixtureApp;
let worker: AnyWorker;

beforeAll(async () => {
  app = await startFixtureApp();
  ({ worker } = await startWorker({ viewport: { width: 320, height: 200 } }));
});

afterAll(async () => {
  await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  await app?.close();
});

function caretColors() {
  const tracked = (globalThis as unknown as Record<symbol, WeakMap<Element, ShadowRoot>>)[Symbol.for('e2e.closedShadowRoots')]!;
  const closed = tracked.get(document.getElementById('caret-host')!)!;
  const nested = closed.getElementById('inner-host')!.shadowRoot!;
  const framed = document.querySelector('iframe')!.contentDocument!;
  const colorIn = (root: Document | ShadowRoot, id: string) => getComputedStyle(root.getElementById(id)!).caretColor;
  return {
    colors: {
      ...Object.fromEntries(['plain', 'notes', 'secret', 'editor', 'leaf'].map((id) => [id, colorIn(document, id)])),
      shadowed: colorIn(closed, 'shadowed'),
      nested: colorIn(nested, 'nested'),
      framed: colorIn(framed, 'framed'),
    },
    adopted: [document, closed, nested, framed].map((root) => root.adoptedStyleSheets.length),
  };
}

function duringCapture(page: CdpPage, act: () => Promise<void>): void {
  const send = page.session.send.bind(page.session);
  vi.spyOn(page.session, 'send').mockImplementation(async (method, ...params) => {
    if (method === 'Page.captureScreenshot') await act();
    return send(method, ...params as Parameters<typeof send> extends [unknown, ...infer Rest] ? Rest : never);
  });
}

async function withPage(route: string, body: (page: TestPage, readCaret: () => Promise<ReturnType<typeof caretColors>>, capture: (act: () => Promise<void>) => Promise<unknown>) => Promise<void>): Promise<void> {
  const opened = await openHandle(worker);
  try {
    const page = await testPage(opened.handle);
    await page.goto(`${app.url}${route}`);
    const cdp = opened.handle.target(undefined).page;
    const readCaret = async () => (await cdp.callFunction(cdp.mainFrame, caretColors.toString(), [])).value as ReturnType<typeof caretColors>;
    await body(page, readCaret, (act) => {
      duringCapture(cdp, act);
      return opened.handle.artifacts.screenshot({}, operation);
    });
  } finally {
    vi.restoreAllMocks();
    await opened.close();
  }
}

it('hides the caret in the page, its shadow roots, and its frames during a screenshot, and restores each after', async () => {
  await withPage('/caret', async (_page, readCaret, capture) => {
    const before = await readCaret();
    expect(before).toEqual({ colors: VISIBLE, adopted: [0, 0, 0, 0] });
    let during: typeof before | undefined;

    await capture(async () => { during = await readCaret(); });

    expect(during?.colors).toEqual(Object.fromEntries(Object.keys(VISIBLE).map((id) => [id, HIDDEN])));
    expect(await readCaret()).toEqual(before);
  });
});

it('restores the caret everywhere when the screenshot fails', async () => {
  await withPage('/caret', async (_page, readCaret, capture) => {
    const before = await readCaret();

    await expect(capture(() => Promise.reject(new Error('capture failed')))).rejects.toThrow('capture failed');

    expect(await readCaret()).toEqual(before);
  });
});

it('hides the caret on a page whose style-src policy blocks style elements', async () => {
  await withPage('/caret-csp', async (page, _readCaret, capture) => {
    const caretColor = () => page.evaluate(() => getComputedStyle(document.getElementById('plain')!).caretColor);
    let during: string | undefined;

    await capture(async () => { during = await caretColor(); });

    expect(during).toBe(HIDDEN);
    expect(await caretColor()).toBe('rgb(0, 0, 0)');
  });
});
