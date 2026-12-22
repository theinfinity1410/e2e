import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { capturePixels } from '../../src/chromium/capture.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { call, driverOf, openHandle, startWorker, testPage, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';

const operation = call({ timeoutMs: 5_000, origin: 'agent' });
let app: FixtureApp;
let worker: AnyWorker;
let opened: OpenedHandle | undefined;
let release: () => void = () => undefined;

beforeAll(async () => {
  app = await startFixtureApp();
  ({ worker } = await startWorker({ app: { url: app.url }, viewport: { width: 320, height: 200 } }));
});

afterEach(async () => {
  release();
  await opened?.close();
});

afterAll(async () => {
  await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  await app?.close();
});

async function pageWithHeldFrame(attributes = '') {
  opened = await openHandle(worker);
  const { handle } = opened;
  const page = await testPage(handle);
  const held = new Promise<void>((resolve) => { release = resolve; });
  let routed!: () => void;
  const reached = new Promise<void>((resolve) => { routed = resolve; });
  await driverOf(handle).route('**/held.html', async (route) => {
    routed();
    await held;
    await route.abort();
  });
  await page.goto(app.url);
  await page.evaluate((extra) => {
    document.body.insertAdjacentHTML('beforeend', `<iframe ${extra} src="/held.html"></iframe>`);
  }, attributes);
  await reached;
  return { page, handle, cdp: handle.target(undefined).page };
}

describe('a frame whose navigation is held', () => {
  it('leaves the observation whole and its pixels proven masked', async () => {
    const { handle, cdp } = await pageWithHeldFrame();

    expect((await handle.observe({}, operation)).truncated).toBeUndefined();
    expect(await capturePixels(cdp, operation)).toMatchObject({ maskedRegionCount: 0, maskingProven: true });
  });

  it('masks a secure field the parent wrote into the initial document', async () => {
    const { page, cdp } = await pageWithHeldFrame();
    await page.evaluate(() => {
      document.querySelector('iframe')!.contentDocument!.body.innerHTML = '<input type="password" value="hunter2">';
    });

    expect(await capturePixels(cdp, operation)).toMatchObject({ maskedRegionCount: 1, maskingProven: true });
  });

  it('captures past a sandboxed frame no script can reach', async () => {
    const { cdp } = await pageWithHeldFrame('sandbox');

    expect(await capturePixels(cdp, operation)).toMatchObject({ maskedRegionCount: 0, maskingProven: true });
  });
});
