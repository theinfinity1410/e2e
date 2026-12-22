import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { browserArchive } from '../helpers/zip.ts';

const BIN = path.resolve(import.meta.dirname, '../../dist/bin.js');

function runBin(args: readonly string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(process.execPath, [BIN, ...args], { stdio: 'ignore', env: { ...process.env, ...env } });
}

function exited(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function downloadsFrom(answer: RequestListener): Promise<{ readonly browsers: string; readonly env: NodeJS.ProcessEnv }> {
  const browsers = mkdtempSync(path.join(tmpdir(), 'e2e-web-cli-'));
  const server = createServer(answer);
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
    rmSync(browsers, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const toLocalServer = `const real = fetch; globalThis.fetch = (url, init) => real(new URL(new URL(url).pathname, ${JSON.stringify(origin)}), init);`;
  return { browsers, env: { E2E_BROWSERS_PATH: browsers, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(toLocalServer)}` } };
}

describe('e2e-web', () => {
  it('installs the headless shell alone or with the full browser, and exits 0 without a download once they are installed', async () => {
    const downloads: string[] = [];
    const { env } = await downloadsFrom((request, response) => {
      const root = path.posix.basename(String(request.url), '.zip');
      downloads.push(root);
      response.end(browserArchive(root));
    });
    const shell = expect.stringMatching(/^chrome-headless-shell-/);
    const full = expect.stringMatching(/^chrome-(?!headless-shell)/);

    expect(await exited(runBin(['install', '--only-shell'], env))).toEqual({ code: 0, signal: null });
    expect(downloads).toEqual([shell]);
    expect(await exited(runBin(['install', 'chromium'], env))).toEqual({ code: 0, signal: null });
    expect(downloads).toEqual([shell, full]);
    expect(await exited(runBin(['install', 'chromium'], env))).toEqual({ code: 0, signal: null });
    expect(downloads).toHaveLength(2);
  });

  it('ends the download when the command gets SIGTERM, leaves nothing behind, and exits 143', async () => {
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => { started = resolve; });
    let closed!: () => void;
    const downloadClosed = new Promise<void>((resolve) => { closed = resolve; });
    const { browsers, env } = await downloadsFrom((_request, response) => {
      response.once('close', closed);
      response.writeHead(200, { 'content-length': '1000000' });
      response.write('PK', started);
    });

    const child = runBin(['install', 'chromium'], env);
    await downloading;
    child.kill('SIGTERM');

    expect(await exited(child)).toEqual({ code: 143, signal: null });
    await downloadClosed;
    expect(readdirSync(browsers)).toEqual([]);
  });
});
