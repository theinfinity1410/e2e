import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { EngineError, InfrastructureError, raceAbort } from '@e2e-dev/core/engine';
import { browserCacheDirectory } from '../install.ts';

const BUILD = 'b6.1.1';
const SHA256: Readonly<Record<string, string>> = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'linux-x64': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'linux-arm64': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
};

type Env = Readonly<Record<string, string | undefined>>;

function cachedFfmpeg(env: Env): string {
  return path.join(browserCacheDirectory(env), `ffmpeg-${BUILD}`, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}

interface Probe {
  readonly controller: AbortController;
  readonly result: Promise<boolean>;
  waiters: number;
}

let probe: Probe | undefined;

function encodesVp9(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-encoders'], {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const encoder = 'libvpx-vp9';
    let tail = '';
    let found = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (found) return;
      const text = tail + chunk;
      found = text.includes(encoder);
      tail = text.slice(1 - encoder.length);
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0 && found));
  });
}

async function systemFfmpeg(signal: AbortSignal): Promise<boolean> {
  if (!probe) {
    const controller = new AbortController();
    probe = { controller, result: encodesVp9(controller.signal), waiters: 0 };
  }
  const active = probe;
  active.waiters++;
  try {
    return await raceAbort(active.result, signal, 'checking ffmpeg');
  } finally {
    if (--active.waiters === 0 && signal.aborted) {
      probe = undefined;
      active.controller.abort();
    }
  }
}

interface Download {
  readonly controller: AbortController;
  readonly owners: Set<Ffmpeg>;
  readonly result: Promise<string>;
}

const downloads = new Map<string, Download>();

export class Ffmpeg {
  private readonly lifetime = new AbortController();

  async ensure(env: Env, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.lifetime.signal.aborted) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const configured = env['E2E_FFMPEG_PATH'];
    if (configured !== undefined && configured !== '') return configured;
    const cached = cachedFfmpeg(env);
    if (existsSync(cached)) return cached;
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    const available = await systemFfmpeg(active);
    active.throwIfAborted();
    if (available) return 'ffmpeg';
    const platform = process.platform === 'win32' ? 'win32-x64' : `${process.platform}-${process.arch}`;
    const sha256 = SHA256[platform];
    if (sha256 === undefined) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `recording video needs an ffmpeg with libvpx-vp9, and none is pinned for ${platform}: set E2E_FFMPEG_PATH`, { retryable: false });
    }
    let pending = downloads.get(cached);
    if (!pending) {
      const controller = new AbortController();
      const result = download(platform, sha256, cached, controller.signal).finally(() => {
        if (downloads.get(cached)?.controller === controller) downloads.delete(cached);
      });
      pending = { controller, result, owners: new Set() };
      downloads.set(cached, pending);
    }
    pending.owners.add(this);
    return raceAbort(pending.result, active, 'downloading ffmpeg');
  }

  dispose(): void {
    this.lifetime.abort();
    for (const [cached, pending] of downloads) {
      if (pending.owners.delete(this) && !pending.owners.size) {
        downloads.delete(cached);
        pending.controller.abort();
      }
    }
  }
}

async function download(platform: string, sha256: string, target: string, signal: AbortSignal): Promise<string> {
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${BUILD}/ffmpeg-${platform}.gz`;
  const failed = (why: string, cause?: unknown): InfrastructureError =>
    new InfrastructureError('BROWSER_INSTALL_FAILED', `downloading ffmpeg for video recording from ${url} failed: ${why}; set E2E_FFMPEG_PATH to an ffmpeg with libvpx-vp9`, { cause });
  let archive: Buffer;
  try {
    const response = await fetch(url, { signal, redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== sha256) throw failed(`its SHA-256 is ${actual}, not the pinned ${sha256}`);
  mkdirSync(path.dirname(target), { recursive: true });
  const staged = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, gunzipSync(archive));
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (cause) {
    rmSync(staged, { force: true });
    if (!existsSync(target)) throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  return target;
}
