import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { call, openHandle, startWorker } from '../helpers/harness.ts';

const FRAME_DOCUMENT = "<style>body{margin:0}button{display:block;float:left;width:100px;height:40px;margin:0;border:0}</style><button onclick='top.clicked.push(this.textContent)'>Left</button><button onclick='top.clicked.push(this.textContent)'>Right</button>";

const PAGE = '<!doctype html><style>body{margin:0}</style><script>window.clicked = []</script>';

function named(tree: SemanticNode, name: string): SemanticNode | undefined {
  if (tree.name === name) return tree;
  for (const child of tree.children ?? []) {
    const found = named(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function framed(style: string, wrap = (iframe: string) => iframe): string {
  return `${PAGE}${wrap(`<iframe style="display:block;border:0;width:200px;height:40px;margin:50px;${style}" srcdoc="${FRAME_DOCUMENT}"></iframe>`)}`;
}

const ROUTES: Readonly<Record<string, string>> = {
  '/moved': framed('transform:translate(30px, 20px)'),
  '/mirrored': framed('transform:scaleX(-1)'),
  '/turned': framed('transform:rotate(180deg)'),
  '/scaled': framed('transform:scale(2);transform-origin:0 0'),
  '/pushed': framed('translate:0 0 100px', (iframe) => `<div style="display:flow-root;perspective:200px;perspective-origin:0 0">${iframe}</div>`),
  '/unchanged': framed('scale:1;rotate:0deg'),
  '/in-inline': framed('', (iframe) => `<span style="transform:scale(2)">${iframe}</span>`),
  '/in-contents': framed('', (iframe) => `<div style="display:contents;transform:scale(2)">${iframe}</div>`),
  '/in-perspective': framed('transform:rotateY(50deg)', (iframe) => `<div style="perspective:300px">${iframe}</div>`),
  '/in-perspective-pushed': framed('translate:0 0 120px;transform:rotateY(30deg)', (iframe) => `<div style="perspective:300px">${iframe}</div>`),
  '/in-dialog': framed('', (iframe) => `<div style="transform:scaleX(-1)"><dialog style="margin:0;padding:0;border:0;width:300px;height:140px">${iframe}</dialog></div><script>document.querySelector('dialog').showModal()</script>`),
  '/offset-calc': framed('translate:calc(10% + 2px) 3px'),
  '/fractional': framed('width:33.3333%'),
  '/turned-twice': framed('transform:rotateY(60deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d">${iframe}</div>`),
  '/flattened': framed('transform:rotateY(-120deg)', (iframe) => `<div style="width:300px;transform:rotateY(60deg);transform-style:preserve-3d;opacity:.5">${iframe}</div>`),
  '/flipped-twice': framed('transform:rotateY(180deg)', (iframe) => `<div style="width:300px;transform:rotateY(180deg);transform-style:preserve-3d">${iframe}</div>`),
  '/barely-widened': `${PAGE}<iframe style="display:block;border:0;width:2000px;height:40px;transform-origin:0 0;transform:scaleX(1.0005)" srcdoc="<style>body{margin:0}button{display:block;width:2000px;height:40px;margin:0;border:0}</style><button>Left</button>"></iframe>`,
  '/barely-narrowed': `${PAGE}<iframe style="display:block;border:0;width:1000px;height:40px;transform-origin:0 0;transform:scaleX(0.9992)" srcdoc="<style>body{margin:0}button{display:block;width:1000px;height:40px;margin:0;border:0}</style><button>Left</button>"></iframe>`,
  '/turned-back': framed('transform:rotateY(40deg);pointer-events:auto', (iframe) => `<div style="width:300px;transform:rotateY(-40deg);transform-style:preserve-3d;pointer-events:none">${iframe}</div>`),
  '/on-path': framed("offset-path:path('M 150 70 L 0 70');offset-rotate:auto"),
  '/upright-middle': framed('rotate:360deg'),
  '/nested-upright': `${PAGE}<iframe style="display:block;border:10px solid black;padding:15px;width:400px;height:200px;transform:scale(2);transform-origin:0 0" src="/upright-middle"></iframe>`,
  '/nested-scaled': `${PAGE}<iframe style="display:block;border:0;width:500px;height:200px;margin:10px;transform:scale(2);transform-origin:0 0" src="/scaled"></iframe>`,
  '/in-form': framed('', (iframe) => `<form><input type="hidden" name="matches">${iframe}</form>`),
  '/dialog-tilted': framed('', (iframe) => `<div style="perspective:250px"><dialog style="margin:0;padding:0;border:0;width:300px;height:140px;transform:rotateY(20deg)">${iframe}</dialog></div><script>document.querySelector('dialog').showModal()</script>`),
  '/bordered-perspective': framed('border:10px solid black;padding:15px;transform:perspective(200px) scale(2);transform-origin:0 0'),
  '/bordered-scaled': framed('border:10px solid black;padding:15px;transform:scale(2);transform-origin:0 0'),
  '/full-turn': framed('transform:rotate(360deg)'),
};

describe('an iframe a CSS transform draws', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let url = '';
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    prepared = prepare(web({ app: { url } }));
  });

  afterAll(async () => {
    await prepared?.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('taps a position in an element of a frame a transform moves, scales, or draws upright, where the element shows', async () => {
    await using session = await launch(prepared);
    for (const route of ['/moved', '/scaled', '/pushed', '/offset-calc', '/dialog-tilted', '/flipped-twice', '/turned-back', '/bordered-perspective', '/bordered-scaled', '/full-turn']) {
      await session.screen.navigate(route);
      await session.screen.frameLocator('iframe').getByRole('button', 'Right').tap({ position: { x: 10, y: 10 } });
      expect(await session.screen.evaluate<string[]>('window.clicked'), route).toEqual(['Right']);
    }
  }, 60_000);

  it('taps an element of a frame in a modal dialog under a transformed ancestor, in an inline element a transform does not draw, and turned under a perspective', async () => {
    await using session = await launch(prepared);
    for (const route of ['/in-dialog', '/in-inline', '/in-perspective', '/in-perspective-pushed']) {
      await session.screen.navigate(route);
      await session.screen.frameLocator('iframe').getByRole('button', 'Right').tap({ timeout: 3000 });
      expect(await session.screen.evaluate<string[]>('window.clicked'), route).toEqual(['Right']);
    }
  }, 60_000);

  it('refuses a tap at a position in an element of a frame a transform mirrors or turns, and taps the element without one', async () => {
    await using session = await launch(prepared);
    for (const route of ['/mirrored', '/turned', '/flattened']) {
      await session.screen.navigate(route);
      const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
      await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 }), route).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(await left.boundingBox(), route).toBeNull();
      expect(await session.screen.evaluate<string[]>('window.clicked'), route).toEqual([]);
      await left.tap();
      expect(await session.screen.evaluate<string[]>('window.clicked'), route).toEqual(['Left']);
    }
  }, 60_000);

  it('refuses a tap at a position in an element of a frame turned twice in one 3D space, and a tap of the element, without tapping anything', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/turned-twice');
    const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
    await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(await left.boundingBox()).toBeNull();
    await expect(left.tap({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual([]);
  });

  it('taps a position in an element of an upright frame a transform that is not plain draws, inside a bordered scaled frame', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/nested-upright');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 350, y: 150, width: 200, height: 80 });
    await right.tap({ position: { x: 10, y: 10 } });
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it('refuses a tap at a position in an element of a frame a motion path turns', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/on-path');
    const left = session.screen.frameLocator('iframe').getByRole('button', 'Left');
    await expect(left.tap({ position: { x: 10, y: 10 }, timeout: 1000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(await left.boundingBox()).toBeNull();
    expect(await session.screen.evaluate<string[]>('window.clicked')).toEqual([]);
  });

  it('shows the agent the box of an element in a frame where it shows, a scale of a hair included, and none in one a transform mirrors or turns', async () => {
    const { worker } = await startWorker(web({ app: { url } }));
    const opened = await openHandle(worker);
    try {
      const boxes: Record<string, SemanticNode['rect']> = {};
      for (const route of Object.keys(ROUTES)) {
        await opened.handle.navigate({ url: `${url}${route}` }, call());
        const left = await vi.waitFor(async () => {
          const found = named((await opened.handle.observe({}, call())).root, 'Left');
          if (found === undefined) throw new Error('the frame has not loaded');
          return found;
        });
        boxes[route] = left.rect;
      }
      expect(boxes).toEqual({
        '/moved': { x: 80, y: 70, width: 100, height: 40 },
        '/mirrored': undefined,
        '/turned': undefined,
        '/scaled': { x: 50, y: 50, width: 200, height: 80 },
        '/pushed': { x: 100, y: 100, width: 200, height: 80 },
        '/unchanged': { x: 50, y: 50, width: 100, height: 40 },
        '/in-inline': { x: 50, y: 50, width: 100, height: 40 },
        '/in-contents': { x: 50, y: 50, width: 100, height: 40 },
        '/in-perspective': undefined,
        '/in-perspective-pushed': undefined,
        '/in-dialog': { x: 50, y: 50, width: 100, height: 40 },
        '/offset-calc': { x: 72, y: 53, width: 100, height: 40 },
        '/fractional': { x: 50, y: 50, width: 100, height: 40 },
        '/turned-twice': undefined,
        '/flattened': undefined,
        '/flipped-twice': { x: expect.closeTo(50, 3), y: 50, width: expect.closeTo(100, 3), height: 40 },
        '/turned-back': { x: expect.closeTo(50, 3), y: 50, width: expect.closeTo(100, 3), height: 40 },
        '/on-path': undefined,
        '/upright-middle': { x: 50, y: 50, width: 100, height: 40 },
        '/nested-upright': { x: 150, y: 150, width: 200, height: 80 },
        '/nested-scaled': { x: 110, y: 110, width: 400, height: 160 },
        '/barely-widened': { x: 0, y: 0, width: expect.closeTo(2001, 2), height: 40 },
        '/barely-narrowed': { x: 0, y: 0, width: expect.closeTo(999.2, 2), height: 40 },
        '/in-form': { x: 50, y: 50, width: 100, height: 40 },
        '/dialog-tilted': { x: expect.closeTo(150 - 100 * Math.cos(Math.PI / 9), 3), y: 50, width: expect.closeTo(100 * Math.cos(Math.PI / 9), 3), height: 40 },
        '/bordered-perspective': { x: 100, y: 100, width: 200, height: 80 },
        '/bordered-scaled': { x: 100, y: 100, width: 200, height: 80 },
        '/full-turn': { x: 50, y: 50, width: 100, height: 40 },
      });
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  }, 60_000);

  it('locates an element the agent saw in a scaled frame at the box the agent saw', async () => {
    const { worker } = await startWorker(web({ app: { url } }));
    const opened = await openHandle(worker);
    try {
      await opened.handle.navigate({ url: `${url}/scaled` }, call());
      const seen = await vi.waitFor(async () => {
        const found = named((await opened.handle.observe({}, call())).root, 'Left');
        if (found?.framePath === undefined) throw new Error('the frame has not loaded');
        return { node: found, framePath: found.framePath };
      });
      const left: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Left', exact: true } } };
      const [located] = await opened.handle.locate({ kind: 'custom', type: 'observedTarget', value: [seen.node.ref.id, ...seen.framePath], source: left }, call());
      expect(seen.node.rect).toEqual({ x: 50, y: 50, width: 200, height: 80 });
      expect(located?.rect).toEqual(seen.node.rect);
    } finally {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});

describe('an out-of-process iframe a CSS transform draws', () => {
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    response.writeHead(200, { 'content-type': 'text/html' });
    const listen = "<!doctype html><style>body{margin:0}</style><script>window.clicked = []; addEventListener('message', (event) => clicked.push(event.data))</script>";
    const pages: Readonly<Record<string, string>> = {
      '/': `${listen}<iframe style="display:block;border:0;width:200px;height:40px;margin:50px;rotate:360deg" src="http://localhost:${port}/frame"></iframe>`,
      '/nested': `${listen}<iframe style="display:block;border:0;width:400px;height:200px;margin:10px" src="http://localhost:${port}/outer"></iframe>`,
      '/scaled-nested': `${listen}<iframe style="display:block;border:0;width:400px;height:200px;margin:10px;transform:scale(2);transform-origin:0 0" src="http://localhost:${port}/holder"></iframe>`,
      '/holder': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:200px;height:40px;margin:20px 30px" src="/frame"></iframe>',
      '/outer': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:140px;margin:20px;rotate:360deg" src="/middle"></iframe>',
      '/middle': '<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:200px;height:40px;margin:50px;rotate:360deg" src="/frame"></iframe>',
      '/frame': "<style>body{margin:0}button{display:block;float:left;width:100px;height:40px;margin:0;border:0}</style><button onclick='top.postMessage(this.textContent, `*`)'>Left</button><button onclick='top.postMessage(this.textContent, `*`)'>Right</button>",
    };
    response.end(pages[request.url ?? '/'] ?? 'not found');
  });

  let chrome: RemoteChrome;
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome(['--site-per-process']);
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint }, app: { url: `http://127.0.0.1:${address.port}` } }));
  }, 60_000);

  afterAll(async () => {
    await prepared?.dispose();
    if (chrome !== undefined) await closeRemoteChrome(chrome);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('taps a position in an element of a frame a transform draws upright', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    const right = session.screen.frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 150, y: 50, width: 100, height: 40 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it('places and taps an element of a frame inside a scaled frame from another site', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/scaled-nested');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 270, y: 50, width: 200, height: 80 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });

  it('taps a position in an element of upright turned frames inside a frame from another site', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/nested');
    const right = session.screen.frameLocator('iframe').frameLocator('iframe').frameLocator('iframe').getByRole('button', 'Right');
    expect(await right.boundingBox()).toEqual({ x: 180, y: 80, width: 100, height: 40 });
    await right.tap({ position: { x: 10, y: 10 } });
    await expect.poll(() => session.screen.evaluate<string[]>('window.clicked')).toEqual(['Right']);
  });
});
