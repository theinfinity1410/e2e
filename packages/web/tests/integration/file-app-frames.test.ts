import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

async function openFile(url: string): Promise<{ page: TestPage; cdp: CdpPage }> {
  opened = await openHandle(worker);
  const page = await testPage(opened.handle);
  await page.goto(url);
  return { page, cdp: opened.handle.target(undefined).page };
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
});
