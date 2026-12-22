import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installedExecutable } from '../../src/install.ts';

export interface RemoteChrome {
  readonly endpoint: string;
  readonly proc: ChildProcess;
  readonly userDataDir: string;
  readonly closed: Promise<void>;
}

export async function closeRemoteChrome(chrome: Omit<RemoteChrome, 'endpoint'>): Promise<void> {
  if (chrome.proc.exitCode === null && chrome.proc.signalCode === null) chrome.proc.kill('SIGKILL');
  await chrome.closed;
  rmSync(chrome.userDataDir, { recursive: true, force: true });
}

export async function launchRemoteChrome(extraArgs: readonly string[] = []): Promise<RemoteChrome> {
  const executable = await installedExecutable('chromium', process.env, true);
  if (executable === false) throw new Error('Chromium is not installed; run "npx @e2e-dev/web install chromium"');
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'e2e-cdp-host-'));
  const proc = spawn(executable, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    'about:blank',
  ]);
  const closed = new Promise<void>((resolve) => proc.once('close', () => resolve()));
  const remote = { proc, userDataDir, closed };
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome never printed a CDP endpoint')), 30_000);
    let buffered = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const match = buffered.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match !== null) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    proc.once('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Chrome exited before it was ready (code ${code}, signal ${signal}):\n${buffered.trim()}`,
        ),
      );
    });
  });
  try {
    const endpoint = await ready;
    return { endpoint, ...remote };
  } catch (cause) {
    await closeRemoteChrome(remote);
    throw cause;
  }
}
