import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserName } from '../../src/browser-connection.ts';
import { launchChromium, type LaunchedChromium } from '../../src/chromium/launch.ts';
import { onHost } from '../helpers/host.ts';
import { startWorker } from '../helpers/harness.ts';

const executable = vi.hoisted(() => ({ path: '' }));
vi.mock('../../src/install.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/install.ts')>()),
  runnableExecutable: async () => ({ executable: executable.path, fullBuild: false }),
}));

const FAKE_BROWSER = `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const input = new net.Socket({ fd: 3 });
const output = new net.Socket({ fd: 4 });
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + '\\n');
const quit = (reason) => setTimeout(() => { log('cleaned up after ' + reason); process.exit(0); }, 200);
const keepAlive = setInterval(() => {}, 1000);
input.on('error', () => {});
output.on('error', () => {});
process.on('SIGTERM', () => { log('SIGTERM'); quit('SIGTERM'); });
input.setEncoding('utf8').on('data', (chunk) => {
  for (const raw of chunk.split('\\0').filter(Boolean)) {
    const { id, method } = JSON.parse(raw);
    log(method);
    if (method === 'Browser.getVersion' && process.env.FAKE_PRODUCT) {
      output.write(JSON.stringify({ id, result: { product: process.env.FAKE_PRODUCT, env: process.env } }) + '\\0');
    }
    if (method === 'Browser.close') {
      output.destroy();
      quit(method);
    }
  }
});
`;

describe.skipIf(process.platform === 'win32')('a browser launched on the pipe', () => {
  let dir: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-fake-browser-'));
    log = path.join(dir, 'log');
    executable.path = path.join(dir, 'e2e-browser-cdp');
    writeFileSync(executable.path, FAKE_BROWSER, { mode: 0o755 });
    vi.stubEnv('FAKE_LOG', log);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const launch = (browserName: BrowserName, product: string, signal?: AbortSignal) => {
    vi.stubEnv('FAKE_PRODUCT', product);
    return launchChromium({ browserName, headed: false, chromiumSandbox: false, timeoutMs: 20_000, signal });
  };
  const environmentOf = async ({ connection }: LaunchedChromium) => (await connection.root.send('Browser.getVersion') as unknown as { env: Record<string, string> }).env;
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

  it.each([['firefox', 'Firefox/161.0'], ['webkit', 'WebKit/624.1']] as const)('keeps the download override and session bus of the caller away from Linux %s', async (browserName, product) => {
    onHost('linux', 501);
    vi.stubEnv('E2E_CDP_DOWNLOAD_DIR', '/tmp/elsewhere');
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/501/bus');
    const browser = await launch(browserName, product);
    try {
      const env = await environmentOf(browser);
      expect(env['FAKE_PRODUCT']).toBe(product);
      expect(env).not.toHaveProperty('E2E_CDP_DOWNLOAD_DIR');
      expect(env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS');
    } finally {
      await browser.close();
    }
  });

  it('shares a private directory with the Linux WebKit sandbox until the browser closes', async () => {
    onHost('linux', 501);
    const browser = await launch('webkit', 'WebKit/624.1');
    const shared = String(browser.downloadRoot);
    try {
      expect((await environmentOf(browser))['E2E_WPE_FILES_DIR']).toBe(shared);
      expect(shared).toMatch(/^\/tmp\/e2e-wpe-[^/]+$/);
      expect(statSync(shared).mode & 0o777).toBe(0o700);
    } finally {
      await browser.close();
    }
    expect(existsSync(shared)).toBe(false);
  });

  it('waits for the browser to clean up when it drops the pipe instead of answering Browser.close', async () => {
    const browser = await launch('firefox', 'Firefox/161.0');
    await browser.close();
    expect(lines()).toEqual(['Browser.getVersion', 'Browser.close', 'cleaned up after Browser.close']);
  });

  it('lets a browser cancelled during startup clean up before it is killed', async () => {
    const cancel = new AbortController();
    const launching = launch('webkit', '', cancel.signal);
    const cancelled = expect(launching).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(lines()).toEqual(['Browser.getVersion']), 15_000);
    cancel.abort();
    await cancelled;
    expect(lines()).toEqual(['Browser.getVersion', 'SIGTERM', 'cleaned up after SIGTERM']);
  });

  it('refuses a build that answers as another browser', async () => {
    await expect(launch('firefox', 'WebKit/624.1')).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('WebKit/624.1') });
  });

  it('refuses a headed launch before it starts the browser, as a configuration error of the worker', async () => {
    await expect(startWorker({ browser: 'firefox' }, { headed: true })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration' });
    expect(lines()).toEqual([]);
  });
});
