import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { web, type BrowserName } from '../../src/index.ts';
import { installedExecutable } from '../../src/install.ts';
import { testPage, type TestPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

function withinFrames(selectors: readonly string[], source: LocatorExpression): LocatorExpression {
  return selectors.reduceRight<LocatorExpression>(
    (inner, selector) => ({ kind: 'custom', type: 'frame', value: selector, source: inner }),
    source,
  );
}

const BUTTON: LocatorExpression = { kind: 'custom', type: 'selector', value: 'button' };
const ROLE_BUTTON: LocatorExpression = {
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } },
};
const VISIBLE_BUTTON: LocatorExpression = {
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, visible: true },
};

const DOCUMENT = `
  <iframe id="hidden" style="visibility: hidden" srcdoc="<button>Hidden</button>"></iframe>
  <div style="visibility: hidden">
    <iframe id="hidden-parent" srcdoc="<button>Hidden parent</button>"></iframe>
    <iframe id="override" style="visibility: visible" srcdoc="<button>Override</button>"></iframe>
  </div>
  <iframe id="outer" style="visibility: hidden" srcdoc="<iframe id='inner' srcdoc='<button>Nested</button>'></iframe>"></iframe>
  <iframe id="aria-hidden" aria-hidden="true" srcdoc="<button>Zoom in</button>"></iframe>
  <div aria-hidden="true"><iframe id="aria-hidden-parent" srcdoc="<button>Send</button>"></iframe></div>
`;

describe('a node inside a hidden frame', () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  let page: TestPage;

  beforeAll(async () => {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    page = await testPage(handle);
    await page.setContent(DOCUMENT);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('reads as hidden when its frame, an ancestor of the frame, or an enclosing frame is hidden', async () => {
    for (const frames of [['#hidden'], ['#hidden-parent'], ['#outer', '#inner']]) {
      const matches = await handle.locate(withinFrames(frames, BUTTON), operation);
      expect(matches).toHaveLength(1);
      expect(matches[0]!.states?.hidden).toBe(true);
    }
  });

  it('reads as shown in a frame that shows itself again under a hidden ancestor', async () => {
    const matches = await handle.locate(withinFrames(['#override'], BUTTON), operation);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.states?.hidden).toBeUndefined();
  });

  it('is no match of a visible or role query, indexed or not', async () => {
    const first: LocatorExpression = { kind: 'index', source: VISIBLE_BUTTON, index: 'first' };
    for (const expression of [VISIBLE_BUTTON, first, ROLE_BUTTON]) {
      expect(await handle.locate(withinFrames(['#hidden'], expression), operation)).toEqual([]);
      expect(await handle.locate(withinFrames(['#override'], expression), operation)).toHaveLength(1);
    }
  });

  it('is a match of a role query in a frame that only aria-hidden hides from its parent document', async () => {
    for (const frames of [['#aria-hidden'], ['#aria-hidden-parent']]) {
      expect(await handle.locate(withinFrames(frames, ROLE_BUTTON), operation)).toHaveLength(1);
    }
  });

  it('reads as shown once the frame shows again', async () => {
    await page.evaluate(() => { document.getElementById('hidden')!.style.visibility = 'visible'; });
    const matches = await handle.locate(withinFrames(['#hidden'], BUTTON), operation);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.states?.hidden).toBeUndefined();
  });

  it('reports a stale match while it waits on a hidden frame the locator no longer picks', async () => {
    await page.setContent('<iframe id="first" data-active hidden srcdoc="<button>Go</button>"></iframe><iframe id="second" srcdoc="<button>Go</button>"></iframe>');
    const [node] = await handle.locate(withinFrames(['iframe[data-active]'], BUTTON), operation);
    await page.evaluate(() => {
      setTimeout(() => {
        document.getElementById('first')!.removeAttribute('data-active');
        document.getElementById('second')!.setAttribute('data-active', '');
      }, 300);
    });
    await expect(handle.perform(node!.ref, { kind: 'tap' }, operation)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

const SHOWN_LATER = `<!doctype html>
  <iframe hidden srcdoc="<label><input type=checkbox checked> Save card</label><button class=pay hidden onclick=&quot;parent.paid = 'preview'&quot;>Preview</button><button onclick=&quot;parent.paid = 'pay'&quot;>Pay</button>"></iframe>
  <button onclick="setTimeout(ready, 300)">Continue</button>
  <script>
    function ready() {
      const frame = document.querySelector('iframe');
      const [preview, pay] = frame.contentDocument.querySelectorAll('button');
      frame.contentDocument.querySelector('input').checked = false;
      preview.classList.remove('pay');
      pay.classList.add('pay');
      frame.hidden = false;
    }
  </script>`;

const BROWSERS: readonly { readonly name: BrowserName; readonly installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: await installedExecutable('firefox', process.env, false) !== false },
];

describe.each(BROWSERS)('a frame the app shows after it sets up its controls, in $name', ({ name, installed }) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(SHOWN_LATER);
  });
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    if (installed) prepared = prepare(web({ browser: name, app: { url: `http://127.0.0.1:${address.port}` } }));
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(!installed)('waits for the frame to show before a check or a click acts inside it', async () => {
    await using session = await launch(prepared);
    const { screen } = session;
    await screen.navigate('/');
    await screen.getByRole('button', 'Continue').click();
    const box = screen.frameLocator('iframe').locator('input');
    await box.check({ timeout: 10_000 });
    await box.waitFor();
    expect(await box.isChecked()).toBe(true);
    await screen.navigate('/');
    await screen.getByRole('button', 'Continue').click();
    await screen.frameLocator('iframe').locator('.pay').click({ timeout: 10_000 });
    expect(await screen.evaluate(() => Reflect.get(window, 'paid'))).toBe('pay');
  });
});
