import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebEngine, WebOptions } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { driverOf, call, openHandle, startWorker, testStep, type OpenedHandle, type Driver, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

function pageVersion(browser: Driver): Promise<string> {
  return browser.shown.evaluate(async () => {
    const data = (navigator as Navigator & {
      userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ fullVersionList: { brand: string; version: string }[] }> };
    }).userAgentData;
    if (data === undefined) return navigator.userAgent;
    const { fullVersionList } = await data.getHighEntropyValues(['fullVersionList']);
    return fullVersionList.map((entry) => `${entry.brand}/${entry.version}`).join(' ');
  });
}

let app: FixtureApp;

beforeAll(async () => {
  app = await startFixtureApp();
});

afterAll(async () => {
  await app.close();
});

interface Running {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly opened: OpenedHandle;
}

function fixtureOf(handle: AnySurface): Driver {
  return driverOf(handle, [], { action: 30_000, test: 30_000 });
}

async function withBrowser(options: Omit<WebOptions, 'app'>, body: (browser: Driver, running: Running) => Promise<void>): Promise<void> {
  const { engine, worker } = await startWorker({ app: { url: `${app.url}/` }, ...options });
  try {
    const opened = await openHandle(worker);
    try {
      await body(fixtureOf(opened.handle), { engine, worker, opened });
    } finally {
      await opened.close();
    }
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }
}

describe('browser identity', () => {
  it('names the engine and reports the version the page itself reports', async () => {
    await withBrowser({}, async (browser) => {
      expect(browser.metadata.browser).toBe('chromium');
      expect(browser.metadata.version).toMatch(/^\d+(\.\d+)+$/);
      await browser.shown.navigate('/');
      expect(await pageVersion(browser)).toContain(`/${browser.metadata.version}`);
    });
  }, 60_000);

  it('keeps the real version and a desktop client hint when the target overrides the user agent with a phone one', async () => {
    const phone = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
    let real = '';
    await withBrowser({}, async (browser) => { real = browser.metadata.version; });
    await withBrowser({ userAgent: phone }, async (browser, { opened }) => {
      await browser.shown.navigate('/');
      expect(await browser.shown.evaluate(() => navigator.userAgent)).toBe(phone);
      expect(await browser.shown.evaluate(() => (navigator as Navigator & { userAgentData?: { mobile: boolean } }).userAgentData?.mobile ?? null)).toBe(false);
      expect(browser.metadata.version).toBe(real);
      expect(browser.metadata.browser).toBe('chromium');
      await expect(opened.handle.info(call())).resolves.toEqual({ browser: `chromium ${real}`, 'user agent': phone });
    });
  }, 60_000);
});

describe('browser identity over CDP', () => {
  let chrome: RemoteChrome;

  beforeAll(async () => {
    chrome = await launchRemoteChrome();
  }, 60_000);

  afterAll(async () => {
    if (chrome !== undefined) await closeRemoteChrome(chrome);
  });

  it('reports the attached browser by what its own DevTools endpoint reports', async () => {
    const { port } = new URL(chrome.endpoint);
    const reported = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { Browser: string };
    await withBrowser({ connect: { cdpEndpoint: () => chrome.endpoint } }, async (browser) => {
      expect(browser.metadata.browser).toBe('chromium');
      expect(reported.Browser.split('/')[1]).toBe(browser.metadata.version);
    });
  }, 60_000);
});

describe('what a handle adds to context', () => {
  it('puts the browser members on context flat, names the browser in metadata', async () => {
    await withBrowser({}, async (browser, { opened }) => {
      const extension = opened.handle.extend(testStep());
      expect(extension).not.toHaveProperty('aliases');
      const members: Record<string, unknown> = { ...extension.context };
      expect(typeof members['cookies']).toBe('function');
      for (const member of ['goto', 'reload', 'back', 'forward', 'keyboard', 'mouse']) expect(members).not.toHaveProperty(member);
      expect(members).not.toHaveProperty('name');
      expect(members).not.toHaveProperty('version');
      expect({ ...extension.metadata }).toEqual({ browser: browser.metadata.browser, version: browser.metadata.version });
      expect(typeof opened.handle.screens.url).toBe('function');
      expect(typeof opened.handle.screens.title).toBe('function');
      expect(opened.handle).not.toHaveProperty('page');
    });
  }, 60_000);
});

describe('browser identity outside its handle', () => {
  it('is INVALID_STATE once the handle closed, not a stale answer', async () => {
    await withBrowser({}, async (browser, { opened }) => {
      expect(browser.metadata.version).not.toBe('');
      await opened.close();
      expect(() => browser.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => browser.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    });
  }, 60_000);

  it('stays INVALID_STATE on a fixture kept while the next handle runs, whose browser is not its own', async () => {
    await withBrowser({}, async (browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        expect(() => browser.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => browser.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(fixtureOf(next.handle).metadata.version).toMatch(/^\d+(\.\d+)+$/);
      } finally {
        await next.close();
      }
    });
  }, 60_000);

  it('is INVALID_STATE on a fixture first made after its handle closed, while the next one runs', async () => {
    await withBrowser({}, async (_browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        const late = fixtureOf(opened.handle);
        expect(() => late.metadata.browser).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => late.metadata.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      } finally {
        await next.close();
      }
    });
  }, 60_000);
});
