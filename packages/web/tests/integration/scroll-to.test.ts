import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EngineError, type NodeRef, type ScrollEdge } from '@e2e-dev/core/engine';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { call, openHandle, startWorker, testPage, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';
import { frameNode, selectorNode } from '../helpers/locators.ts';

let host: DomPage;
let page: DomPage;

beforeAll(async () => {
  host = await openDomPage({ viewport: { width: 800, height: 600 } });
});

afterAll(async () => {
  await page?.close();
  await host?.close();
});

beforeEach(async () => {
  await page?.close();
  page = await host.another();
});

const ROWS = Array.from({ length: 60 }, (_, index) => `<p style="height: 40px; margin: 0">Row ${index + 1}</p>`).join('');

async function scrollTarget(selector: string | undefined): Promise<NodeRef> {
  if (selector === undefined) return (await page.observe()).root.ref;
  return (await page.locate(selectorNode(selector)))[0]!.ref;
}

async function scroll(edge: ScrollEdge, selector?: string, timeoutMs = 2_000): Promise<void> {
  await page.handle.perform(await scrollTarget(selector), { kind: 'scrollTo', edge }, call({ timeoutMs }));
}

function offsets(selector?: string): Promise<{ top: number; left: number; maxTop: number; maxLeft: number }> {
  return page.evaluate((query) => {
    const element = query === undefined ? document.scrollingElement! : document.querySelector(query)!;
    return {
      top: element.scrollTop,
      left: element.scrollLeft,
      maxTop: element.scrollHeight - element.clientHeight,
      maxLeft: element.scrollWidth - element.clientWidth,
    };
  }, selector);
}

describe('scrollTo on the screen', () => {
  it('scrolls the page to its bottom and back to its top', async () => {
    await page.setContent(ROWS);
    await scroll('bottom');
    const bottom = await offsets();
    expect(bottom.maxTop).toBeGreaterThan(0);
    expect(bottom.top).toBe(bottom.maxTop);
    await scroll('top');
    expect((await offsets()).top).toBe(0);
  });

  it('scrolls the pane under the viewport center when the page itself does not scroll', async () => {
    await page.setContent(`
      <body style="margin: 0; overflow: hidden">
        <header style="height: 60px">Shell</header>
        <main id="pane" style="height: 540px; overflow-y: auto">${ROWS}</main>
      </body>`);
    await scroll('bottom');
    const pane = await offsets('#pane');
    expect(pane.top).toBe(pane.maxTop);
    expect((await offsets()).top).toBe(0);
  });

  it('scrolls the page, not a pane that happens to sit under the center', async () => {
    await page.setContent(`<div style="height: 250px"></div><div id="pane" style="height: 200px; overflow-y: auto">${ROWS}</div>${ROWS}`);
    await scroll('bottom');
    const root = await offsets();
    expect(root.top).toBe(root.maxTop);
    expect((await offsets('#pane')).top).toBe(0);
  });

  it('lands at once under scroll-behavior: smooth', async () => {
    await page.setContent(`<style>html { scroll-behavior: smooth }</style>${ROWS}`);
    await scroll('bottom');
    const root = await offsets();
    expect(root.top).toBe(root.maxTop);
  });

  it.each(['open', 'closed'] as const)('reaches a pane inside a %s shadow root at the center', async (mode) => {
    await page.setContent('<body style="margin: 0; overflow: hidden"><div id="host"></div></body>');
    await page.evaluate(([rows, shadowMode]) => {
      const root = document.getElementById('host')!.attachShadow({ mode: shadowMode });
      root.innerHTML = `<div id="pane" style="height: 600px; overflow-y: auto">${rows}</div>`;
      (window as unknown as { pane: Element }).pane = root.getElementById('pane')!;
    }, [ROWS, mode] as const);
    await scroll('bottom');
    const pane = await page.evaluate(() => {
      const element = (window as unknown as { pane: Element }).pane;
      return { top: element.scrollTop, maxTop: element.scrollHeight - element.clientHeight };
    });
    expect(pane.maxTop).toBeGreaterThan(0);
    expect(pane.top).toBe(pane.maxTop);
  });

  it('resolves with nothing scrolled when the page is shorter than the viewport', async () => {
    await page.setContent('<p>Short</p>');
    await scroll('bottom');
    expect((await offsets()).top).toBe(0);
  });

  it('leaves a page locked with overflow: hidden alone', async () => {
    await page.setContent(`<body style="overflow: hidden">${ROWS}</body>`);
    await scroll('bottom');
    expect((await offsets()).top).toBe(0);
  });

  it('follows content that grows at the bottom until it stops growing', async () => {
    await page.setContent(`<div id="feed">${ROWS}</div>
      <script>
        let batches = 0;
        addEventListener('scroll', () => {
          if (batches < 3 && innerHeight + scrollY >= document.body.scrollHeight - 1) {
            batches += 1;
            document.getElementById('feed').insertAdjacentHTML('beforeend', '<p style="height: 400px">Batch ' + batches + '</p>');
          }
        });
      </script>`);
    await scroll('bottom');
    const bottom = await offsets();
    expect(await page.evaluate(() => document.body.innerText)).toContain('Batch 3');
    expect(bottom.top).toBe(bottom.maxTop);
  });

  it('gives up with OPERATION_TIMEOUT when the content never stops growing', async () => {
    await page.setContent(`${ROWS}
      <script>
        addEventListener('scroll', () => document.body.insertAdjacentHTML('beforeend', '<p style="height: 400px">More</p>'));
      </script>`);
    const failure = await scroll('bottom', undefined, 400).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(EngineError);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('more content kept loading at the bottom edge') });
  });

  it('fails with OPERATION_TIMEOUT when the page is busy as the budget ends', async () => {
    await page.setContent(`${ROWS}
      <script>
        addEventListener('scroll', () => {
          document.body.insertAdjacentHTML('beforeend', '<p style="height: 400px">More</p>');
          requestAnimationFrame(() => setTimeout(() => { const end = Date.now() + 300; while (Date.now() < end); }, 0));
        });
      </script>`);
    const failure = await scroll('bottom', undefined, 400).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('finishes while the page clock is paused, whose timers never fire', async () => {
    await page.handle.clock({ method: 'install', ms: Date.now() });
    await page.setContent(ROWS);
    await page.handle.clock({ method: 'pauseAt', ms: Date.now() + 60_000 });
    await scroll('bottom');
    const bottom = await offsets();
    expect(bottom.top).toBe(bottom.maxTop);
  });

  it('follows a feed that loads from an IntersectionObserver on a sentinel row', async () => {
    await page.setContent(`<!doctype html><body style="margin: 0"><div id="feed">${ROWS}</div><div id="sentinel" style="height: 1px"></div>
      <script>
        let batches = 0;
        const sentinel = document.getElementById('sentinel');
        const observer = new IntersectionObserver((entries) => {
          if (batches < 3 && entries.some((entry) => entry.isIntersecting)) {
            batches += 1;
            document.getElementById('feed').insertAdjacentHTML('beforeend', '<p style="height: 400px; margin: 0">Batch ' + batches + '</p>');
            // Observe again, as feed libraries do, so the next visit reports afresh.
            observer.unobserve(sentinel);
            observer.observe(sentinel);
          }
        });
        observer.observe(sentinel);
      </script></body>`);
    await scroll('bottom');
    const bottom = await offsets();
    expect(await page.evaluate(() => document.body.innerText)).toContain('Batch 3');
    expect(bottom.top).toBe(bottom.maxTop);
  });
});

describe('scrollTo out of budget', () => {
  it('says the budget ran out, not that content kept loading, on a static page with too little budget', async () => {
    await page.setContent(ROWS);
    const failure = await scroll('bottom', undefined, 40).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'the budget ran out before the first jump toward the bottom edge' });
    expect((await offsets()).top).toBe(0);
  });

  it('jumps nowhere when the step is cancelled while the page is busy', async () => {
    await page.setContent(ROWS);
    const ref = await scrollTarget(undefined);
    await page.evaluate(() => void setTimeout(() => { const end = Date.now() + 400; while (Date.now() < end); }, 0));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const failure = await page.handle.perform(ref, { kind: 'scrollTo', edge: 'bottom' }, call({ timeoutMs: 2_000, signal: controller.signal })).catch((cause: unknown) => cause);
    expect(failure).toBeDefined();
    expect((await offsets()).top).toBe(0);
  });

  it('fails a node that leaves the page as stale, and leaves the page where it was', async () => {
    await page.setContent(`<div id="pane" style="height: 300px; overflow-y: auto">${ROWS}</div>${ROWS}
      <script>
        document.getElementById('pane').addEventListener('scroll', (event) => event.target.replaceWith(event.target.cloneNode(true)), { once: true });
      </script>`);
    const failure = await scroll('bottom', '#pane').catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect((await offsets()).top).toBe(0);
  });

  it('fails with OPERATION_TIMEOUT, not as stale, when the located pane left and the page stayed busy past the budget', async () => {
    await page.setContent(`<!doctype html><body style="margin: 0"><div id="pane" style="height: 100vh; overflow-y: auto"><p id="first">Row 0</p>${ROWS}</div>
      <script>
        document.getElementById('pane').addEventListener('scroll', (event) => {
          event.target.remove();
          requestAnimationFrame(() => setTimeout(() => { const end = Date.now() + 1_000; while (Date.now() < end); }, 0));
        }, { once: true });
      </script></body>`);
    const failure = await scroll('bottom', '#first', 800).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('fails as stale when the located node is gone and the container left with it', async () => {
    await page.setContent(`<div id="pane" style="height: 300px; overflow-y: auto">${ROWS}</div>
      <script>
        document.getElementById('pane').addEventListener('scroll', (event) => event.target.remove(), { once: true });
      </script>`);
    const failure = await scroll('bottom', '#pane', 1_000).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

describe('scrolling through the engine', () => {
  let server: Server;
  let origin: string;
  let worker: AnyWorker | undefined;
  let opened: OpenedHandle | undefined;
  let handle: AnySurface;
  const ENDLESS = `<!doctype html><div data-testid="feed">${ROWS}</div>
    <script>addEventListener('scroll', () => document.body.insertAdjacentHTML('beforeend', '<p style="height: 400px">More</p>'));</script>`;
  const operation = (timeoutMs = 1_000) => call({ timeoutMs });

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(ENDLESS);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ({ worker } = await startWorker());
    opened = await openHandle(worker);
    handle = opened.handle;
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('pages without measuring non-clipping wrappers on every swipe', async () => {
    const shown = await testPage(handle);
    await shown.setContent(`<!doctype html><main><div id="list" style="height:320px;overflow:auto">${ROWS}</div></main>
      <script>
        const list = document.getElementById('list');
        list.onscroll = () => requestAnimationFrame(() => {
          list.dataset.first = list.children[Math.floor(list.scrollTop / 40)].textContent;
        });
      </script>`);
    const [list] = await handle.locate(selectorNode('#list'), operation());
    await shown.evaluate(() => {
      const wrapper = document.querySelector('main')!;
      const read = wrapper.getBoundingClientRect.bind(wrapper);
      wrapper.getBoundingClientRect = () => {
        wrapper.dataset.measured = 'yes';
        return read();
      };
    });
    for (const row of ['Row 7', 'Row 13', 'Row 19']) {
      await handle.perform(list!.ref, { kind: 'swipe', direction: 'down', distance: 0.75, durationMs: 400 }, operation());
      expect(await shown.evaluate(() => document.getElementById('list')!.dataset.first)).toBe(row);
    }
    expect(await shown.evaluate(() => document.querySelector('main')!.dataset.measured ?? 'no')).toBe('no');
  });

  it('still scrolls an absolute list into view through a scaled clipping ancestor', async () => {
    const shown = await testPage(handle);
    await shown.setContent(`<!doctype html><div id="outer" style="height:280px;overflow:hidden;transform:scale(.8);transform-origin:top left">
      <main style="position:relative;height:540px">
        <div id="list" style="position:absolute;top:300px;left:0;right:0;height:240px;overflow:auto">${ROWS}</div>
      </main>
      </div>`);
    const [list] = await handle.locate(selectorNode('#list'), operation());
    expect((await handle.measureViewportIntersection(list!.ref, operation())).ratio).toBe(0);
    await handle.perform(list!.ref, { kind: 'swipe', direction: 'down', distance: 0.75, durationMs: 400 }, operation());
    expect(await shown.evaluate(() => document.getElementById('outer')!.scrollTop)).toBe(260);
    expect(await shown.evaluate(() => document.getElementById('list')!.scrollTop)).toBe(144);
  });

  it('swipes a list through its gutter, not a pane inside it that covers its centre and keeps its own scroll', async () => {
    const shown = await testPage(handle);
    await shown.setContent(`<!doctype html><div id="list" style="position:relative;width:400px;height:200px;overflow:auto">
      <aside id="pane" style="position:absolute;top:8px;left:8px;right:8px;height:184px;overflow:auto;overscroll-behavior:contain"><div style="height:500px">Notes</div></aside>
      <div style="height:950px"></div>
    </div>`);
    const [list] = await handle.locate(selectorNode('#list'), operation());
    await handle.perform(list!.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    await expect.poll(() => shown.evaluate(() => [document.getElementById('list')!.scrollTop, document.getElementById('pane')!.scrollTop])).toEqual([100, 0]);
  });

  it.each(['visible clip', 'clip'])('keeps the pane above still for a list clipped only across (%s)', async (overflow) => {
    const shown = await testPage(handle);
    await shown.setContent(`<!doctype html><div id="outer" style="height:480px;overflow:auto">
      <div style="height:170px"></div>
      <div style="width:200px;height:240px;border:12px solid;overflow:${overflow}">
        <div id="list" style="width:260px;height:240px;overflow:auto">${ROWS}</div>
      </div>
      <div style="height:400px"></div>
    </div>`);
    const [list] = await handle.locate(selectorNode('#list'), operation());
    await handle.perform(list!.ref, { kind: 'swipe', direction: 'down', distance: 0.75, durationMs: 400 }, operation());
    expect(await shown.evaluate(() => document.getElementById('outer')!.scrollTop)).toBe(0);
    expect(await shown.evaluate(() => document.getElementById('list')!.scrollTop)).toBe(180);
  });

  it.each(['clip visible', 'clip'])('keeps the pane above still for a list the wrapper clips down (%s)', async (overflow) => {
    const shown = await testPage(handle);
    await shown.setContent(`<!doctype html><div id="outer" style="height:480px;overflow:auto">
      <div style="height:170px"></div>
      <div style="width:240px;height:200px;border:12px solid;overflow:${overflow}">
        <div id="list" style="width:240px;height:260px;overflow:auto">${ROWS}</div>
      </div>
      <div style="height:400px"></div>
    </div>`);
    const [list] = await handle.locate(selectorNode('#list'), operation());
    await handle.perform(list!.ref, { kind: 'swipe', direction: 'down', distance: 0.75, durationMs: 400 }, operation());
    expect(await shown.evaluate(() => document.getElementById('outer')!.scrollTop)).toBe(0);
    expect(await shown.evaluate(() => document.getElementById('list')!.scrollTop)).toBe(195);
  });

  it.each(['screen', 'locator'] as const)('keeps the reason an endless feed ran out of budget on the %s form', async (form) => {
    await handle.navigate({ url: `${origin}/` }, operation(10_000));
    const { root } = await handle.observe({}, operation(10_000));
    const ref = form === 'screen'
      ? root.ref
      : (await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'feed', exact: true } } }, operation(10_000)))[0]!.ref;
    const failure = await handle.perform(ref as NodeRef, { kind: 'scrollTo', edge: 'bottom' }, operation()).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('more content kept loading at the bottom edge') });
  });
});

describe('scrollTo on a node', () => {
  const PANE = `<div id="pane" style="height: 300px; overflow-y: auto">${ROWS}</div>${ROWS}`;

  it('scrolls the node itself, not the page around it', async () => {
    await page.setContent(PANE);
    await scroll('bottom', '#pane');
    const pane = await offsets('#pane');
    expect(pane.top).toBe(pane.maxTop);
    expect((await offsets()).top).toBe(0);
  });

  it('scrolls the nearest ancestor that scrolls when the node does not', async () => {
    await page.setContent(PANE);
    await scroll('bottom', '#pane p:first-child');
    const pane = await offsets('#pane');
    expect(pane.top).toBe(pane.maxTop);
  });

  it('scrolls the page from a node when the body\'s overflow belongs to the viewport, not the body itself', async () => {
    await page.setContent(`<!doctype html><style>html, body { height: 100% } body { overflow-x: hidden }</style><p id="first">Row 0</p>${ROWS}`);
    await scroll('bottom', '#first');
    const root = await offsets();
    expect(root.maxTop).toBeGreaterThan(0);
    expect(root.top).toBe(root.maxTop);
  });

  it.each([
    ['ltr', 'right'],
    ['ltr', 'left'],
    ['rtl', 'right'],
    ['rtl', 'left'],
  ] as const)('reaches the %s carousel\'s %s edge', async (dir, edge) => {
    const cards = Array.from({ length: 20 }, (_, index) => `<span style="display: inline-block; width: 200px">Card ${index + 1}</span>`).join('');
    await page.setContent(`<div id="carousel" dir="${dir}" style="width: 400px; overflow-x: auto; white-space: nowrap">${cards}</div>`);
    await page.on('#carousel', (element) => {
      element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2 * (getComputedStyle(element).direction === 'rtl' ? -1 : 1);
    });
    await scroll(edge, '#carousel');
    const carousel = await offsets('#carousel');
    const start = dir === 'ltr' ? 'left' : 'right';
    const endOffset = dir === 'ltr' ? carousel.maxLeft : -carousel.maxLeft;
    const expected = edge === start ? 0 : endOffset;
    expect(Math.abs(carousel.left - expected)).toBeLessThanOrEqual(1);
  });

  it('scrolls the frame\'s own page from a node inside an iframe, and leaves the outer page alone', async () => {
    await page.setContent(`<iframe id="frame" style="height: 300px; width: 400px" srcdoc="${ROWS.replaceAll('"', '&quot;')}"></iframe>${ROWS}`);
    const [inner] = await page.locate({ kind: 'index', source: frameNode('#frame', selectorNode('p')), index: 'first' });
    await page.handle.perform(inner!.ref, { kind: 'scrollTo', edge: 'bottom' }, call({ timeoutMs: 2_000 }));
    const frame = await page.on('#frame', (element) => {
      const root = (element as HTMLIFrameElement).contentDocument!.documentElement;
      return { top: root.scrollTop, maxTop: root.scrollHeight - root.clientHeight };
    });
    expect(frame.maxTop).toBeGreaterThan(0);
    expect(frame.top).toBe(frame.maxTop);
    expect((await offsets()).top).toBe(0);
  });

  it.each(['open', 'closed'] as const)('walks from a slotted node up through its slot to the pane in a %s shadow root', async (mode) => {
    await page.setContent(`<div id="host">${ROWS}</div>`);
    await page.evaluate((shadowMode) => {
      const root = document.getElementById('host')!.attachShadow({ mode: shadowMode });
      root.innerHTML = '<div id="pane" style="height: 300px; overflow-y: auto"><slot></slot></div>';
      (window as unknown as { pane: Element }).pane = root.getElementById('pane')!;
    }, mode);
    await scroll('bottom', '#host p:first-child');
    const pane = await page.evaluate(() => {
      const element = (window as unknown as { pane: Element }).pane;
      return { top: element.scrollTop, maxTop: element.scrollHeight - element.clientHeight };
    });
    expect(pane.maxTop).toBeGreaterThan(0);
    expect(pane.top).toBe(pane.maxTop);
    expect((await offsets()).top).toBe(0);
  });

  it('keeps the container when the located row unmounts while the list grows', async () => {
    await page.setContent(`<div id="pane" style="height: 300px; overflow-y: auto"><p id="row" style="height: 40px; margin: 0">Row</p>${ROWS}</div>
      <script>
        let batches = 0;
        const pane = document.getElementById('pane');
        pane.addEventListener('scroll', () => {
          if (batches < 3 && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1) {
            batches += 1;
            document.getElementById('row')?.remove();
            pane.insertAdjacentHTML('beforeend', '<p style="height: 400px; margin: 0">Batch ' + batches + '</p>');
          }
        });
      </script>`);
    await scroll('bottom', '#row');
    const pane = await offsets('#pane');
    expect(await page.evaluate(() => document.body.innerText)).toContain('Batch 3');
    expect(pane.top).toBe(pane.maxTop);
  });

  it.each([
    ['body', 'contain: paint'],
    ['body', 'contain: layout'],
    ['body', 'contain: size'],
    ['body', 'contain: inline-size'],
    ['body', 'contain: style'],
    ['body', 'container-type: inline-size'],
    ['body', 'container-type: size'],
    ['body', 'container-type: anchored'],
    ['html', 'container-type: anchored'],
    ['body', 'container-type: scroll-state anchored'],
    ['html', 'contain: layout'],
  ])('scrolls a body whose overflow stays its own under %s { %s }, from a node and from the screen', async (on, style) => {
    const content = (form: string) => `<!doctype html><html style="${on === 'html' ? style : ''}">`
      + `<body style="margin: 0; height: 100vh; overflow: auto; ${on === 'body' ? style : ''}"><p id="first">Row 0 ${form}</p>${ROWS}</body></html>`;
    for (const form of ['node', 'screen'] as const) {
      await page.setContent(content(form));
      await scroll('bottom', form === 'node' ? '#first' : undefined);
      const body = await offsets('body');
      expect(body.maxTop, form).toBeGreaterThan(0);
      expect(body.top, form).toBe(body.maxTop);
      expect((await offsets()).top, form).toBe(0);
    }
  });

  it.each(['html', 'body'])('scrolls the page, not the body, under %s { container-type: scroll-state }, which applies no containment', async (on) => {
    const style = 'container-type: scroll-state';
    const content = (form: string) => `<!doctype html><html style="height: 100%; ${on === 'html' ? style : ''}">`
      + `<body style="margin: 0; height: 100%; overflow-y: auto; ${on === 'body' ? style : ''}"><p id="first">Row 0 ${form}</p>${ROWS}</body></html>`;
    for (const form of ['node', 'screen'] as const) {
      await page.setContent(content(form));
      await scroll('bottom', form === 'node' ? '#first' : undefined);
      const root = await offsets();
      expect(root.maxTop, form).toBeGreaterThan(0);
      expect(root.top, form).toBe(root.maxTop);
    }
  });

  it('walks out of a shadow root to its host when the page replaced the global ShadowRoot', async () => {
    await page.setContent(`<div id="pane" style="height: 300px; overflow-y: auto"><div id="host"></div>${ROWS}</div>${ROWS}
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p id="start">Start</p>';
        window.ShadowRoot = function ShadowRoot() {};
      </script>`);
    await scroll('bottom', '#start');
    const pane = await offsets('#pane');
    expect(pane.top).toBe(pane.maxTop);
    expect((await offsets()).top).toBe(0);
  });

  it('finishes for a node in a cross-origin iframe out of view, which renders no frames', async () => {
    const inner = `<div id="pane" style="height: 300px; overflow-y: auto">${ROWS}</div>`;
    await page.setContent(`<div style="height: 2000px"></div><iframe id="frame" style="height: 400px; width: 400px" src="data:text/html,${encodeURIComponent(inner)}"></iframe>`);
    const [pane] = await page.locate(frameNode('#frame', selectorNode('#pane')));
    await page.handle.perform(pane!.ref, { kind: 'scrollTo', edge: 'bottom' }, call({ timeoutMs: 10_000 }));
    const shown = page.handle.target(undefined).page;
    const [frame] = shown.childFrames(shown.mainFrame);
    const offsetsInFrame = await shown.evaluateMainWorld<{ top: number; maxTop: number }>(frame!.frameId, () => {
      const element = document.getElementById('pane')!;
      return { top: element.scrollTop, maxTop: element.scrollHeight - element.clientHeight };
    });
    expect(offsetsInFrame.maxTop).toBeGreaterThan(0);
    expect(offsetsInFrame.top).toBe(offsetsInFrame.maxTop);
  });

  it('waits for a node that is not visible yet, then scrolls it', async () => {
    await page.setContent(`<div id="pane" style="display: none; height: 300px; overflow-y: auto">${ROWS}</div>
      <script>setTimeout(() => { document.getElementById('pane').style.display = 'block'; }, 200);</script>`);
    await scroll('bottom', '#pane');
    const pane = await offsets('#pane');
    expect(pane.maxTop).toBeGreaterThan(0);
    expect(pane.top).toBe(pane.maxTop);
  });
});
