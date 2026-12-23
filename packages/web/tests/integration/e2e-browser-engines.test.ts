import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch, type SessionEvent } from '@e2e-dev/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { surfaceOf, web } from '../../src/engine.ts';
import { installedExecutable } from '../../src/install.ts';
import { decodePng } from '../helpers/png.ts';

const PAGE = `<!doctype html><title>Orders</title>
<style>body { margin: 0; background: rgb(0, 128, 0) }</style>
<h1>Orders</h1>
<label>Name <input id="name"></label>
<button onclick="greeting.textContent = 'Hello ' + document.getElementById('name').value">Greet</button>
<button onclick="fetch('/api/total').then((r) => r.json()).then(({ total }) => { sum.textContent = 'Total ' + total; })">Load total</button>
<a href="/report" download>Export</a>
<label>Folder <input id="folder" type="file" webkitdirectory></label>
<button onclick="document.getElementById('folder').click()">Pick folder</button>
<p id="greeting"></p><p id="sum"></p>`;

const PINNED = createRequire(import.meta.url)('../../browsers.json') as Readonly<Record<'firefox' | 'webkit', Readonly<Record<string, object>>>>;

const INSTALLED = {
  firefox: await installedExecutable('firefox', process.env, false) !== false,
  webkit: await installedExecutable('webkit', process.env, false) !== false,
} as const;

describe.each(['firefox', 'webkit'] as const)('web({ browser: %j })', (browser) => {
  const ready = INSTALLED[browser];
  let server: Server;
  let url = '';

  beforeAll(async () => {
    if (!ready) return;
    server = createServer((request, response) => {
      if (request.url === '/api/total') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"total":1}');
      if (request.url === '/report') return void response.writeHead(200, { 'content-disposition': 'attachment; filename="report.csv"' }).end('a,b');
      if (request.url === '/teapot') return void response.writeHead(418).end();
      if (request.url === '/echo') return void response.end(request.headers.cookie ?? '');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    if (!ready) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.runIf(process.env['E2E_REQUIRE_E2E_BROWSERS'] === '1' && `${process.platform}-${process.arch}` in PINNED[browser])('has its pinned build installed where the run requires it', () => {
    expect(ready, `run "npx @e2e-dev/web install ${browser}"`).toBe(true);
  });

  it.skipIf(!ready)('drives the page, its cookies, network, downloads, and raw CDP on the pinned build', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    expect(client.metadata.browser).toBe(browser);
    expect(client.metadata.version).toMatch(/^\d+\.\d+/);

    await screen.navigate('/');
    expect(JSON.stringify(await screen.tree())).toContain('Load total');
    await screen.getByRole('textbox', { name: 'Name' }).fill('Ada');
    await screen.getByRole('button', { name: 'Greet' }).click();
    await expect.poll(() => screen.evaluate(() => document.getElementById('greeting')!.textContent)).toBe('Hello Ada');

    await client.route('**/api/total', (route) => route.fulfill({ json: { total: 42 } }));
    await screen.getByRole('button', { name: 'Load total' }).tap();
    await expect.poll(() => screen.evaluate(() => document.getElementById('sum')!.textContent)).toBe('Total 42');

    await client.setCookies([{ name: 'session', value: 'ada', url: '/' }]);
    expect(await client.cookies()).toEqual([expect.objectContaining({ name: 'session', value: 'ada' })]);
    expect(await screen.evaluate(() => fetch('/echo').then((response) => response.text()))).toBe('session=ada');

    const image = decodePng(await readFile(await screen.screenshot()));
    expect(image).toMatchObject({ width: 1280, height: 720 });
    expect(image.pixelAt(1_200, 700)).toEqual([0, 128, 0, 255]);

    const download = await client.waitForDownload(() => screen.getByRole('link', { name: 'Export' }).click());
    expect(download.suggestedFilename).toBe('report.csv');
    expect(await readFile(download.path, 'utf8')).toBe('a,b');

    const live = surfaceOf(client)!;
    const { result } = await live.page().send<{ result: { value: unknown } }>('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    expect(result.value).toBe('Orders');
    expect((await live.browser().send<{ product: string }>('Browser.getVersion')).product).toContain(client.metadata.version);
    const { targetInfo } = await live.browser().send('Target.getTargetInfo', { targetId: live.targetId() });
    expect(targetInfo).toMatchObject({ type: 'page', targetId: live.targetId(), browserContextId: live.contextId() });
  }, 60_000);

  it.skipIf(!ready)('presses editing keys that change nothing and the same keys where they edit', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    await screen.navigate('/');
    const field = screen.getByRole('textbox', { name: 'Name' });
    const state = () => screen.evaluate(() => {
      const { value, selectionStart, selectionEnd } = document.querySelector<HTMLInputElement>('#name')!;
      return [value, selectionStart, selectionEnd];
    });
    const press = async (...keys: readonly string[]) => {
      for (const key of keys) await field.press(key);
      return state();
    };

    expect(await press('ArrowLeft', 'Backspace', 'Delete')).toEqual(['', 0, 0]);
    await field.fill('abc');
    expect(await press('ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'Backspace')).toEqual(['abc', 0, 0]);
    expect(await press('Delete', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'Delete')).toEqual(['bc', 2, 2]);
    expect(await press('Backspace', 'Shift+ArrowLeft')).toEqual(['b', 0, 1]);
  }, 60_000);

  it.skipIf(!ready)('uploads a folder with relative paths, through the input and its chooser', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'e2e-folder-'));
    try {
      const folder = path.join(root, 'site');
      await mkdir(path.join(folder, 'assets'), { recursive: true });
      await writeFile(path.join(folder, 'index.html'), 'home');
      await writeFile(path.join(folder, 'assets', 'logo.bin'), new Uint8Array([0, 128, 255]));
      await using client = await launch(web({ browser, app: { url } }));
      const { screen } = client;
      for (const control of [screen.getByLabel('Folder'), screen.getByRole('button', { name: 'Pick folder' })]) {
        await screen.navigate('/');
        await screen.evaluate(() => {
          const input = document.querySelector<HTMLInputElement>('#folder')!;
          input.addEventListener('change', () => { document.title = Array.from(input.files!, (file) => file.webkitRelativePath).join(' '); });
          return null;
        });
        await control.setInputFiles(folder);
        await screen.evaluate(() => Array.from({ length: 300 }, () => Array.from({ length: 20_000 }, (_, index) => ({ index })).length).length);
        expect(await screen.evaluate(() => Promise.all(Array.from(document.querySelector<HTMLInputElement>('#folder')!.files!, async (file) => (
          [file.webkitRelativePath, [...new Uint8Array(await file.arrayBuffer())]]
        ))))).toEqual([['site/assets/logo.bin', [0, 128, 255]], ['site/index.html', [104, 111, 109, 101]]]);
        expect(await screen.title()).toBe('site/assets/logo.bin site/index.html');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(!ready)('logs a failed request as a network event, not as console output of the page', async () => {
    const events: SessionEvent[] = [];
    await using client = await launch(web({ browser, app: { url } }), { onEvent: (event) => events.push(event) });
    await client.screen.navigate('/');
    const page = surfaceOf(client)!.page();
    const reported = page.once<{ entry: { source: string } }>('Log.entryAdded', ({ entry }) => entry.source === 'network');
    await client.screen.evaluate(async () => {
      await fetch('/teapot');
      console.error('no coffee');
      setTimeout(() => { throw new RangeError('no cups'); }, 0);
      return null;
    });
    await reported;
    await expect.poll(() => events.map(({ type }) => type)).toEqual(expect.arrayContaining(['network', 'console', 'pageError']));
    expect(events.filter(({ type }) => type === 'network')).toEqual([expect.objectContaining({ status: 418, url: `${url}/teapot` })]);
    expect(events.filter(({ type }) => type === 'console')).toEqual([expect.objectContaining({ level: 'error', text: 'no coffee' })]);
  }, 60_000);

  it.skipIf(!ready)('returns from an evaluate that navigates the page', async () => {
    await using client = await launch(web({ browser, app: { url } }));
    const { screen } = client;
    for (let round = 0; round < 10; round += 1) {
      await screen.navigate('/');
      await screen.evaluate('(target) => { window.location.href = target; }', `${url}/echo?${String(round)}`);
      await screen.waitForURL(`**/echo?${String(round)}`);
    }
  }, 60_000);
});
