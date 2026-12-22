import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { launch } from '@e2e-dev/core';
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

});
