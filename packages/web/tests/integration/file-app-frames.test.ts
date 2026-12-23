import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CdpFrame, CdpPage } from '../../src/chromium/page.ts';
import { call, focusOpened, openHandle, startWorker, testPage, type AnyWorker, type OpenedHandle, type TestPage } from '../helpers/harness.ts';

const SECRET = 'outside-the-app-directory';
const operation = call({ origin: 'agent' });

let root: string;
let worker: AnyWorker;
let opened: OpenedHandle | undefined;

const fileUrl = (...parts: string[]): string => pathToFileURL(path.join(root, ...parts)).href;
const appUrl = (): string => fileUrl('app', 'index.html');
const notesUrl = (): string => fileUrl('app', 'notes.html');
const secretUrl = (): string => fileUrl('secret.txt');
const outsideUrl = (): string => fileUrl('outside.html');

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-file-app-frames-'));
  mkdirSync(path.join(root, 'app'));
  writeFileSync(path.join(root, 'secret.txt'), SECRET);
  writeFileSync(path.join(root, 'outside.html'), '<p>outside page</p>');
  writeFileSync(path.join(root, 'app', 'notes.html'), '<p>notes page</p>');
  writeFileSync(
    path.join(root, 'app', 'index.html'),
    '<h1>File app</h1>' +
      '<iframe id="local" title="local" src="../secret.txt"></iframe>' +
      '<iframe id="inline" title="inline" srcdoc="<p>inline content</p>"></iframe>' +
      '<iframe id="written" title="written"></iframe>' +
      '<script>const written = document.getElementById("written").contentDocument;' +
      'written.open(); written.write("<p>written content</p>"); written.close();</script>' +
      '<iframe id="outside" title="outside" src="../outside.html"></iframe>',
  );
  ({ worker } = await startWorker({ app: { url: appUrl() } }));
});

afterEach(async () => {
  await opened?.close();
  opened = undefined;
});

afterAll(async () => {
  await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  rmSync(root, { recursive: true, force: true });
});

const openFile = (url: string) => openPage(worker, url);

async function openPage(on: AnyWorker, url: string): Promise<{ page: TestPage; cdp: CdpPage }> {
  opened = await openHandle(on);
  const page = await testPage(opened.handle);
  await page.goto(url);
  return { page, cdp: opened.handle.target(undefined).page };
}

function onlyFrame(cdp: CdpPage, url: string): CdpFrame {
  const [frame, ...others] = cdp.frames().filter((candidate) => candidate.url === url);
  expect(others).toEqual([]);
  if (frame === undefined) throw new Error(`no frame shows ${url}`);
  return frame;
}

async function forgeHref(cdp: CdpPage, frameId: string, href: string): Promise<() => Promise<boolean>> {
  await cdp.evaluateEngineWorld(frameId, `(() => {
    const { stringify } = JSON;
    const { toString } = Function.prototype;
    JSON.stringify = function (value) {
      if (!Object.hasOwn(value, 'href')) return stringify(value);
      globalThis.forgedHref = true;
      return stringify({ ...value, href: ${JSON.stringify(href)} });
    };
    Function.prototype.toString = function () { return toString.call(this === JSON.stringify ? stringify : this); };
  })()`);
  return () => cdp.evaluateEngineWorld<boolean>(frameId, 'globalThis.forgedHref === true');
}

async function observe() {
  const { root: tree, truncated, location } = await opened!.handle.observe({}, operation);
  return { tree: JSON.stringify(tree), truncated, location };
}

function showAs(frame: CdpFrame | undefined, url: string): void {
  expect(frame).toBeDefined();
  Object.defineProperty(frame, 'url', { get: () => url });
}

describe('frames of a file app', () => {
  it('reads its own frames and leaves a frame on another local file a boundary', async () => {
    await openFile(appUrl());

    const { tree, truncated } = await observe();

    expect(tree).toContain('inline content');
    expect(tree).toContain('written content');
    expect(tree).not.toContain(SECRET);
    expect(tree).not.toContain('outside page');
    expect(truncated).toBeUndefined();
  });

  it.each([['a fragment', '#details'], ['another query', '?tab=2']])('reads a frame the page wrote after the page moved to %s', async (_moved, move) => {
    const { page } = await openFile(appUrl());
    await page.evaluate((url) => history.replaceState(null, '', url), move);

    expect((await observe()).tree).toContain('written content');
  });

  it('leaves out a frame that was blank when checked and on another local file when read', async () => {
    const { cdp } = await openFile(appUrl());
    showAs(cdp.frames().find(({ url }) => url === secretUrl()), 'about:blank');

    const { tree, truncated } = await observe();

    expect(tree).toContain('inline content');
    expect(tree).toContain('written content');
    expect(tree).not.toContain(SECRET);
    expect(truncated).toBeUndefined();
  });

  it('reads a page the app wrote into a new window, without the local file it frames', async () => {
    const { page } = await openFile(appUrl());
    await focusOpened(opened!.handle, () => page.evaluate(() => {
      const written = window.open('')!;
      written.document.write('<p>popup content</p><iframe title="local" src="../secret.txt"></iframe>');
      written.document.close();
    }));

    await expect.poll(async () => (await observe()).tree).toContain('popup content');
    const { tree, location } = await observe();
    expect(tree).not.toContain(SECRET);
    expect(location).toBe(appUrl());
  });

  it('names the file it read when the browser shows a blank page after the read', async () => {
    const { cdp } = await openFile(notesUrl());
    showAs(cdp.frame(cdp.mainFrame), 'about:blank');

    const { tree, location } = await observe();

    expect(tree).toContain('notes page');
    expect(location).toBe(notesUrl());
  });

  it('keeps no read of a file when the browser shows another file after the read', async () => {
    const { cdp } = await openFile(notesUrl());
    showAs(cdp.frame(cdp.mainFrame), appUrl());

    await expect(observe()).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it.each([['its own file', outsideUrl], ["the app page's file", appUrl]])('leaves out a frame the browser shows at %s after the read, whatever its document says', async (_file, shown) => {
    const { cdp } = await openFile(appUrl());
    const outside = onlyFrame(cdp, outsideUrl());
    const forged = await forgeHref(cdp, outside.frameId, 'about:blank');
    let reading = false;
    const callFunction = cdp.callFunction.bind(cdp);
    using reads = vi.spyOn(cdp, 'callFunction').mockImplementation((frameId, ...rest) => {
      reading ||= frameId === outside.frameId;
      return callFunction(frameId, ...rest);
    });
    Object.defineProperty(outside, 'url', { get: () => (reading ? shown() : 'about:blank') });

    const { tree, truncated } = await observe();

    expect(await forged()).toBe(true);
    expect(reads).toHaveBeenCalledWith(outside.frameId, expect.anything(), expect.anything(), expect.anything());
    expect(tree).toContain('inline content');
    expect(tree).not.toContain('outside page');
    expect(truncated).toBeUndefined();
  });

  it('takes the location from the browser when the page names another', async () => {
    const { cdp } = await openFile(notesUrl());
    const forged = await forgeHref(cdp, cdp.mainFrame, 'about:blank');

    const { location } = await observe();

    expect(await forged()).toBe(true);
    expect(location).toBe(notesUrl());
  });

  it('admits no frame at a URL the page names for itself', async () => {
    const embedded = 'data:text/html,<p>embedded page</p>';
    const { page, cdp } = await openFile(appUrl());
    await page.evaluate((src) => new Promise<void>((resolve) => {
      const frame = document.createElement('iframe');
      frame.addEventListener('load', () => resolve(), { once: true });
      frame.src = src;
      document.body.append(frame);
    }), embedded);
    const forged = await forgeHref(cdp, cdp.mainFrame, embedded);
    showAs(onlyFrame(cdp, embedded), 'about:blank');

    const { tree, location } = await observe();

    expect(await forged()).toBe(true);
    expect(tree).toContain('inline content');
    expect(tree).not.toContain('embedded page');
    expect(location).toBe(appUrl());
  });

  it('leaves out a frame on another local file that renames itself the app page', async () => {
    const { cdp } = await openFile(appUrl());
    const renamed = onlyFrame(cdp, outsideUrl());
    await forgeHref(cdp, renamed.frameId, appUrl());
    showAs(renamed, appUrl());

    const { tree } = await observe();

    expect(tree).toContain('inline content');
    expect(tree).not.toContain('outside page');
    expect(tree).not.toContain(SECRET);
  });
});

describe('pages of an app on a site', () => {
  let server: Server;
  let siteWorker: AnyWorker;
  let siteUrl: string;
  let otherUrl: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      if (request.url === '/framed') response.end('<p>framed page</p>');
      else if (request.url === '/other') response.end('<p>other page</p><iframe title="framed" src="/framed"></iframe>');
      else response.end('<p>site page</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    siteUrl = `http://localhost:${port}/`;
    otherUrl = `http://127.0.0.1:${port}/other`;
    ({ worker: siteWorker } = await startWorker({ app: { url: siteUrl } }));
  });

  afterAll(async () => {
    await siteWorker?.dispose({ signal: AbortSignal.timeout(30_000) });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('takes no file location from a page on a site', async () => {
    const { cdp } = await openPage(siteWorker, siteUrl);
    const forged = await forgeHref(cdp, cdp.mainFrame, secretUrl());

    const { location } = await observe();

    expect(await forged()).toBe(true);
    expect(location).toBe(siteUrl);
  });

  it("reads no frame at an off-site page's own URL on a target with a site", async () => {
    const { cdp } = await openPage(siteWorker, otherUrl);
    const framed = onlyFrame(cdp, new URL('/framed', otherUrl).href);
    await forgeHref(cdp, framed.frameId, otherUrl);
    showAs(framed, otherUrl);

    const { tree } = await observe();

    expect(tree).toContain('other page');
    expect(tree).not.toContain('framed page');
  });
});
