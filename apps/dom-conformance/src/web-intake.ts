import type { EngineCall } from '@e2e-dev/core/engine';
import { decodeJsonTransfer, type JsonTransfer } from '@e2e-dev/dom';
import { defaultChromiumSandbox } from '../../../packages/web/src/browser-connection.ts';
import { launchChromium } from '../../../packages/web/src/chromium/launch.ts';
import { CdpPage } from '../../../packages/web/src/chromium/page.ts';
import { CdpRefRegistry, observePage } from '../../../packages/web/src/chromium/read.ts';
import { web } from '../../../packages/web/src/engine.ts';
import { READ_TIMEOUT_MS, TEST_ID_ATTRIBUTE, VIEWPORT, type Intake, type RawNode } from './intake.ts';

function call(): EngineCall {
  return { signal: AbortSignal.timeout(READ_TIMEOUT_MS), timeoutMs: READ_TIMEOUT_MS, origin: 'test' };
}

function listenToReads(page: CdpPage): RawNode[][] {
  const documents: RawNode[][] = [];
  const callFunction = page.callFunction.bind(page);
  page.callFunction = async (frameId, source, args, options) => {
    const result = await callFunction(frameId, source, args, options);
    if (options?.returnByValue === false) {
      const payload = result.objectId === undefined
        ? result.value as JsonTransfer<{ nodes: RawNode[] }> | undefined
        : await page.callOn<JsonTransfer<{ nodes: RawNode[] }>>(frameId, result.objectId, 'function () { return Array.isArray(this) ? this[0] : this; }');
      if (payload != null) documents.push(decodeJsonTransfer(payload).nodes);
    }
    return result;
  };
  return documents;
}

async function openLocator(app: URL) {
  const worker = await web({ app: { url: app.href }, viewport: VIEWPORT, testIdAttribute: TEST_ID_ATTRIBUTE }).start!({
    projectRoot: process.cwd(),
    headed: false,
    signal: call().signal,
    onEvent: () => undefined,
  });
  const dispose = () => worker.dispose({ signal: AbortSignal.timeout(10_000) });
  try {
    const handle = await worker.launch({ signal: call().signal, onEvent: () => undefined });
    return {
      handle,
      async close() {
        try {
          await handle.dispose({ signal: AbortSignal.timeout(10_000) });
        } finally {
          await dispose();
        }
      },
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

export const webIntake: Intake = {
  name: 'web',
  async open(origin) {
    const app = new URL(origin);
    const browser = await launchChromium({
      headed: false,
      chromiumSandbox: defaultChromiumSandbox(),
      timeoutMs: READ_TIMEOUT_MS,
    });
    try {
      const { connection } = browser;
      const { targetId } = await connection.root.send('Target.createTarget', { url: 'about:blank' });
      const page = await CdpPage.attach({ connection, targetId, viewport: VIEWPORT, deviceScaleFactor: 1 });
      const documents = listenToReads(page);
      const registry = new CdpRefRegistry();
      const settings = { testIdAttribute: TEST_ID_ATTRIBUTE, base64Transfer: true, site: app.hostname };
      const locator = await openLocator(app);
      return {
        async read(url) {
          await page.navigate(url, { waitUntil: 'load', timeoutMs: READ_TIMEOUT_MS });
          documents.length = 0;
          const { root } = await observePage(page, registry, settings, undefined, call());
          return { documents: [...documents], tree: root };
        },
        async locate(url, expressions) {
          await locator.handle.navigate!({ url }, call());
          const matches = [];
          for (const expression of expressions) matches.push(await locator.handle.locate!(expression, call()));
          return matches;
        },
        async close() {
          try {
            await locator.close();
          } finally {
            await browser.close();
          }
        },
      };
    } catch (cause) {
      await browser.close();
      throw cause;
    }
  },
};
