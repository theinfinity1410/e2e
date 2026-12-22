import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultChromiumSandbox } from '../../src/browser-connection.ts';
import { launchChromium } from '../../src/chromium/launch.ts';
import { web } from '../../src/engine.ts';

const executable = vi.hoisted(() => ({ path: '' }));
vi.mock('../../src/install.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/install.ts')>()),
  runnableExecutable: async () => ({ executable: executable.path, fullBuild: false }),
}));

describe.skipIf(process.platform === 'win32')('a Chromium that exits at launch', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function launchPrinting(script: string, chromiumSandbox: boolean): Promise<unknown> {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fake-chromium-'));
    dirs.push(dir);
    executable.path = path.join(dir, 'chromium');
    writeFileSync(executable.path, `#!/bin/sh\n${script}\nexit 1\n`, { mode: 0o755 });
    return launchChromium({ headed: false, chromiumSandbox, timeoutMs: 10_000 }).then(
      async (browser) => {
        await browser.close();
        throw new Error('the fake browser launched');
      },
      (cause: unknown) => cause,
    );
  }

  it('turns a sandbox failure into an error naming the option, without the browser output', async () => {
    const failure = await launchPrinting('echo "[1:1:FATAL:zygote_host_impl_linux.cc(128)] No usable sandbox! secret-output" >&2', true);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('web({ chromiumSandbox: false })') });
    expect((failure as Error).message).not.toContain('secret-output');
  });

  it('passes --no-sandbox only when asked, and keeps what the browser printed for any other failure', async () => {
    const [on, off] = await Promise.all([true, false].map((sandbox) => launchPrinting('echo "missing display" "$@" >&2', sandbox)));
    for (const failure of [on, off]) expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('missing display') });
    expect((on as Error).message).not.toContain('--no-sandbox');
    expect((off as Error).message).toContain('--no-sandbox');
  });
});

describe('defaultChromiumSandbox', () => {
  it('is on where the sandbox starts out of the box and off on Linux', () => {
    expect(defaultChromiumSandbox('darwin')).toBe(true);
    expect(defaultChromiumSandbox('win32')).toBe(true);
    expect(defaultChromiumSandbox('linux')).toBe(false);
  });
});

describe('web({ chromiumSandbox })', () => {
  it('rejects a value that is not a boolean as INVALID_CONFIG', () => {
    expect(() => web({ app: { url: 'https://app.example' }, chromiumSandbox: 'yes' as unknown as boolean })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('must be a boolean') }));
  });

  it('accepts true and false', () => {
    expect(() => web({ app: { url: 'https://app.example' }, chromiumSandbox: true })).not.toThrow();
    expect(() => web({ app: { url: 'https://app.example' }, chromiumSandbox: false })).not.toThrow();
  });
});
