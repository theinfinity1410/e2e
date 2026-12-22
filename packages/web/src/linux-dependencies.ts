import { spawn } from 'node:child_process';
import { EngineError, InfrastructureError } from '@e2e-dev/core/engine';

const PACKAGES = [
  'libnspr4',
  'libnss3',
  'libatk1.0-0t64|libatk1.0-0',
  'libatk-bridge2.0-0t64|libatk-bridge2.0-0',
  'libcups2t64|libcups2',
  'libdrm2',
  'libgtk-3-0t64|libgtk-3-0',
  'libx11-xcb1',
  'libxkbcommon0',
  'libxcomposite1',
  'libxdamage1',
  'libxfixes3',
  'libxrandr2',
  'libgbm1',
  'libasound2t64|libasound2',
  'libpango-1.0-0',
  'libcairo2',
  'libatspi2.0-0t64|libatspi2.0-0',
  'libxshmfence1',
  'fonts-liberation',
  'fonts-noto-color-emoji',
].map((names) => names.split('|'));

interface Finished {
  readonly code: number | null;
  readonly stdout: string;
}

interface RunOptions {
  readonly signal: AbortSignal;
  readonly capture?: boolean;
}

function run(command: string, args: readonly string[], { signal, capture = false }: RunOptions): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['inherit', capture ? 'pipe' : 'inherit', capture ? 'ignore' : 'inherit'],
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
      signal,
    });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.once('error', (cause) => {
      if (signal.aborted) {
        reject(new EngineError('CANCELLED', 'system library install cancelled', { retryable: false }));
        return;
      }
      reject(new InfrastructureError('BROWSER_INSTALL_FAILED', `could not run ${command} to install the system libraries the browser needs: ${cause.message}`, { cause }));
    });
    child.once('close', (code) => resolve({ code, stdout }));
  });
}

async function runAsRoot(args: readonly string[], signal: AbortSignal): Promise<void> {
  const [command, ...rest] = process.getuid?.() === 0 ? args : ['sudo', 'env', 'DEBIAN_FRONTEND=noninteractive', ...args];
  const { code } = await run(command!, rest, { signal });
  if (code !== 0) throw new InfrastructureError('BROWSER_INSTALL_FAILED', `"${args.slice(0, 2).join(' ')}" exited with code ${String(code)} while installing the system libraries the browser needs`);
}

export async function installLinuxDependencies(log: (line: string) => void, signal: AbortSignal): Promise<void> {
  if (process.platform !== 'linux') {
    log('--with-deps installs system libraries on Linux only; nothing to do on this system.');
    return;
  }
  const apt = await run('apt-get', ['--version'], { signal, capture: true }).catch((cause: unknown) => {
    if (signal.aborted) throw cause;
    return undefined;
  });
  if (apt?.code !== 0) {
    throw new InfrastructureError('BROWSER_INSTALL_FAILED', '--with-deps needs apt-get, which this system does not have; install the system libraries the browser needs with the package manager of this system');
  }
  await runAsRoot(['apt-get', 'update'], signal);
  const { stdout } = await run('apt-cache', ['show', ...PACKAGES.flat()], { signal, capture: true });
  const available = new Set([...stdout.matchAll(/^Package: (\S+)$/gm)].map((match) => match[1]!));
  const packages = PACKAGES.map((names) => names.find((name) => available.has(name)) ?? names.at(-1)!);
  await runAsRoot(['apt-get', 'install', '-y', '--no-install-recommends', ...packages], signal);
}
