import { describe, expect, it } from 'vitest';
import type { EngineCall, EngineLaunchOptions } from '@e2e-dev/core/engine';
import { ChromiumSurface } from '../../src/chromium/surface.ts';
import type { ChromiumWorker } from '../../src/chromium/worker.ts';
import { webSettings } from '../../src/worker.ts';
import { call } from '../helpers/harness.ts';

function operation(signal = new AbortController().signal): EngineCall {
  return call({ signal, timeoutMs: 1_000 });
}

function unopened(): ChromiumSurface {
  const worker = { settings: webSettings({}, {}, undefined), app: { base: { href: 'https://shop.test/' } }, configuredInitScripts: () => [] };
  const construct = ChromiumSurface as unknown as new (worker: ChromiumWorker, options: EngineLaunchOptions, dir: string) => ChromiumSurface;
  return new construct(worker as unknown as ChromiumWorker, { signal: new AbortController().signal }, '/nonexistent');
}

describe('ChromiumSurface.guard', () => {
  it('refuses an already-cancelled operation as CANCELLED', async () => {
    const surface = unopened();
    const controller = new AbortController();
    controller.abort();
    await expect(surface.guard(operation(controller.signal), 'step', async () => 1)).rejects.toMatchObject({
      code: 'CANCELLED',
      retryable: false,
    });
  });

  it('stops waiting on a call once the operation aborts mid-flight', async () => {
    const surface = unopened();
    const controller = new AbortController();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const pending = surface.guard(operation(controller.signal), 'step', () => {
      enter();
      return new Promise<never>(() => undefined);
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await entered;
    controller.abort();
    await rejected;
  });
});
