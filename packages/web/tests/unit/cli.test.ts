import { describe, expect, it } from 'vitest';
import { main, type InstallRequest } from '../../src/cli.ts';

async function run(args: readonly string[], exitCode = 0) {
  const requests: InstallRequest[] = [];
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    run: async (request) => {
      requests.push(request);
      return exitCode;
    },
  });
  return { code, requests, stdout, stderr };
}

describe('e2e-web', () => {
  it.each<[string[], InstallRequest]>([
    [['install'], { browsers: ['chromium'], withDeps: false, onlyShell: false }],
    [['install', 'chromium'], { browsers: ['chromium'], withDeps: false, onlyShell: false }],
    [['install', 'chromium', '--with-deps'], { browsers: ['chromium'], withDeps: true, onlyShell: false }],
    [['install', '--only-shell', 'webkit', '--with-deps', 'chromium', 'webkit'], { browsers: ['webkit', 'chromium'], withDeps: true, onlyShell: true }],
  ])('installs for %j', async (args, request) => {
    expect(await run(args)).toEqual({ code: 0, requests: [request], stdout: '', stderr: '' });
  });

  it("exits with the install's code", async () => {
    expect((await run(['install'], 143)).code).toBe(143);
  });

  it.each([[['--help']], [['help']], [['install', 'chromium', '-h']]])(
    'prints usage for %j without running anything',
    async (args) => {
      const result = await run(args);
      expect(result).toMatchObject({ code: 0, requests: [] });
      expect(result.stdout).toContain('Usage: npx @e2e-dev/web install [chromium|firefox|webkit ...] [--with-deps] [--only-shell]');
      expect(result.stdout).toContain('pnpm exec e2e-web install');
    },
  );

  it.each([
    [[], 'missing command'],
    [['show-report'], 'unknown command "show-report"'],
    [['install', '--force'], 'unknown option "--force"'],
    [['install', 'firefox', 'safari'], 'unknown browser "safari"; expected chromium, firefox, webkit'],
  ])('rejects %j with exit code 2', async (args, message) => {
    const result = await run(args);
    expect(result).toMatchObject({ code: 2, requests: [] });
    expect(result.stderr).toContain(message);
  });
});
