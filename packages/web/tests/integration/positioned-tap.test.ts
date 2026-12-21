import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import type { WebScreen } from '../../src/engine-entry.ts';
import { web, type BrowserName } from '../../src/index.ts';

const SLIDE = '@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}@keyframes sink{from{transform:translateY(0)}to{transform:translateY(1500px)}}';

const HEARD = "<script>window.heard = []; addEventListener('click', (event) => heard.push([event.target.textContent, event.clientX, event.clientY]))</script>";

const SLIDING_PAGE = "<script>window.heard = []; addEventListener('click', () => heard.push('page')); const frame = () => document.querySelector('iframe'); const inside = () => frame().contentDocument.querySelector('button, input'); const start = () => frame().classList.add('go'); const later = (ms, change) => setTimeout(change, ms)</script>";

const HEAR_VALUE = "onclick='event.stopPropagation(); parent.heard.push(this.value || this.textContent)'";

const HEAR_INSIDE = "onclick='event.stopPropagation(); parent.heard.push(Math.round(frameElement.getBoundingClientRect().left + event.clientX))'";

function sliding(animation: string, control = `<button style='width:120px;height:60px;border:0' ${HEAR_INSIDE}>Inside</button>`, after = ''): string {
  return `<!doctype html><style>body{margin:0}${SLIDE}iframe{display:block;border:0;width:120px;height:60px}iframe.go{animation:${animation}}</style>${SLIDING_PAGE}<iframe srcdoc="<style>body{margin:0;height:60px}</style>${control}<script>document.onclick = () => parent.heard.push('body')</script>"></iframe>${after}`;
}

function bordered(transform: string): string {
  return `<!doctype html><style>body{margin:0}button{display:block;margin:0;padding:0;width:100px;height:40px;border:0 solid black;border-left-width:2px;border-right-width:30px;transform:${transform}}</style>${HEARD}<button>Target</button>`;
}

const ROUTES: Readonly<Record<string, string>> = {
  '/frame-sliding-to-rest': sliding('slide 1500ms linear forwards'),
  '/frame-sliding': sliding('slide 2s linear infinite alternate'),
  '/frame-sliding-pair': sliding('slide 1500ms linear forwards', `<input value='Alpha' style='display:block;box-sizing:border-box;width:120px;height:30px;border:0;padding:0' ${HEAR_VALUE}><input value='Beta' style='display:block;box-sizing:border-box;width:120px;height:30px;border:0;padding:0' ${HEAR_VALUE}>`),
  '/frame-sliding-names': sliding('slide 1500ms linear forwards', `<button style='display:block;width:120px;height:30px;border:0' ${HEAR_VALUE}>Alpha</button><button style='display:block;width:120px;height:30px;border:0' ${HEAR_VALUE}>Beta</button>`),
  '/frame-under-banner': sliding('none', undefined, "<style>iframe{margin-top:450px}</style><button style='position:fixed;left:0;bottom:0;width:100%;height:300px'>Banner</button><div style='height:3000px'></div>"),
  '/frame-in-scaled-box': `<!doctype html><style>body{margin:0}</style>${SLIDING_PAGE}<div id='box' style='width:300px;height:220px;overflow:auto;transform:scale(1.5);transform-origin:0 0'><div style='height:150px'></div><iframe style='display:block;border:0;width:120px;height:60px' srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' ${HEAR_INSIDE}>Inside</button>"></iframe><div style='height:1000px'></div></div><button style='position:fixed;left:0;top:200px;width:100%;height:200px'>Banner</button>`,
  '/frame-sinking': sliding('sink 1500ms linear forwards', undefined, "<div style='height:3000px'></div>"),
  '/frame-sliding-test-id': sliding('slide 1500ms linear forwards', `<button data-testid='inside' style='width:120px;height:60px;border:0' ${HEAR_INSIDE}>Inside</button>`),
  '/frame-sliding-field': sliding('slide 1500ms linear forwards', `<input value='Hello' style='display:block;box-sizing:border-box;width:120px;height:60px;border:0;padding:0' ${HEAR_INSIDE}>`),
  '/growing-border': `<!doctype html><style>body{margin:0}button{display:block;margin:0;padding:0;box-sizing:border-box;width:400px;height:40px;border:0 solid black;border-left-width:1px;transition:border-left-width 1000ms linear}button.grow{border-left-width:301px}</style>${HEARD}<button>Grow</button>`,
  '/swap-from-moving': `<!doctype html><style>body{margin:0}@keyframes grow{from{border-left-width:0}to{border-left-width:300px}}input{display:block;box-sizing:border-box;width:400px;height:30px;border:0 solid black;padding:0}#moving{animation:grow 1s linear infinite}</style><script>window.heard = []</script><input id='moving' value='Alpha' onclick='heard.push(this.id)'><input id='still' value='Beta' onclick='heard.push(this.id)'>`,
  '/still': `<!doctype html><style>body{margin:0}button{display:block;margin:0;width:100px;height:40px;border:0}</style>${HEARD}<button>Still</button>`,
  '/mirrored': bordered('scaleX(-1)'),
  '/turned': bordered('rotate(180deg)'),
};

const BROWSERS: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

describe('a tap at a position on an element', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let url = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function slid(screen: WebScreen, change = 'null'): Promise<ReturnType<WebScreen['getByRole']>> {
    await screen.navigate('/frame-sliding-to-rest');
    const button = screen.frameLocator('iframe').getByRole('button', 'Inside');
    await expect.poll(() => button.boundingBox()).not.toBeNull();
    await screen.evaluate(`(start(), ${change}, true)`);
    return button;
  }

  describe.each(BROWSERS)('in $name', ({ name, installed }) => {
    let prepared: PreparedEngine<ReturnType<typeof web>>;

    beforeAll(() => {
      if (installed) prepared = prepare(web({ browser: name, app: { url } }));
    });

    afterAll(async () => {
      await prepared?.dispose();
    });

    it.skipIf(!installed)('clicks a position on an element that holds still in a frame that never stops moving, where the frame is now', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sliding');
      const button = session.screen.frameLocator('iframe').getByRole('button', 'Inside');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await session.screen.evaluate('(start(), true)');
      await button.click({ position: { x: 60, y: 30 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([expect.any(Number)]);
    }, 30_000);

    it.skipIf(!installed)('clicks a position on the element the locator selects after it swaps values with one that never stops moving', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/swap-from-moving');
      await session.screen.evaluate("(setTimeout(() => { const [a, b] = document.querySelectorAll('input'); [a.value, b.value] = [b.value, a.value] }, 400), true)");
      await session.screen.getByDisplayValue('Alpha').click({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual(['still']);
    }, 30_000);


    it.skipIf(!installed)('taps what covers a position on an element in a frame under a fixed banner, without scrolling the frame out from under it', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-under-banner');
      const button = session.screen.frameLocator('iframe').getByRole('button', 'Inside');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await button.click({ position: { x: 5, y: 5 } });
      expect(await session.screen.evaluate('[window.heard, scrollY]')).toEqual([['page'], 0]);
    }, 30_000);

    it.skipIf(!installed)('taps what covers a position on an element in a frame inside a scaled scroll box, without scrolling the box', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-in-scaled-box');
      const button = session.screen.frameLocator('iframe').getByRole('button', 'Inside');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await button.click({ position: { x: 5, y: 80 } });
      expect(await session.screen.evaluate("[window.heard, document.getElementById('box').scrollTop]")).toEqual([['page'], 0]);
    }, 30_000);

    it.skipIf(!installed)('measures a position from the inner corner once a growing border stops moving it', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/growing-border');
      const button = session.screen.getByRole('button', 'Grow');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await session.screen.evaluate("(document.querySelector('button').classList.add('grow'), true)");
      await button.click({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([['Grow', 306, 5]]);
    }, 30_000);

    it.skipIf(!installed)('taps a position on a still element while the page clock is paused', async () => {
      await using session = await launch(prepared);
      await session.clock.install();
      await session.screen.navigate('/still');
      await session.clock.pauseAt(Date.now() + 60_000);
      await session.screen.getByRole('button', 'Still').tap({ position: { x: 5, y: 6 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([['Still', 5, 6]]);
    }, 30_000);

    it.skipIf(!installed)('measures a position from the inner corner of a mirrored or turned element with uneven borders', async () => {
      await using session = await launch(prepared);
      for (const route of ['/mirrored', '/turned']) {
        await session.screen.navigate(route);
        await session.screen.getByRole('button', 'Target').tap({ position: { x: 5, y: 5 } });
        expect(await session.screen.evaluate('window.heard'), route).toEqual([['Target', 35, 5]]);
      }
    }, 30_000);
  });

  describe('on a touchscreen', () => {
    let prepared: PreparedEngine<ReturnType<typeof web>>;

    beforeAll(() => {
      prepared = prepare(web({ touchscreen: true, app: { url } }));
    });

    afterAll(async () => {
      await prepared.dispose();
    });

    it('taps a position on an element in a frame that slides into place once the frame comes to rest', async () => {
      await using session = await launch(prepared);
      await (await slid(session.screen)).tap({ position: { x: 5, y: 5 } });
      expect(await session.screen.evaluate('window.heard')).toEqual([405]);
    }, 30_000);

    it('refuses a position on an element in a frame that never stops moving, without tapping anything', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sliding');
      await session.screen.evaluate("(start(), true)");
      await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ position: { x: 5, y: 5 }, timeout: 1_500 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('still moving'),
      });
      expect(await session.screen.evaluate('window.heard')).toEqual([]);
    }, 30_000);

    it('refuses a position on an element that hides, or whose frame hides, while the frame slides, without tapping anything', async () => {
      await using session = await launch(prepared);
      for (const hide of [
        "later(300, () => { inside().style.visibility = 'hidden' })",
        "later(300, () => { frame().style.visibility = 'hidden' })",
      ]) {
        const button = await slid(session.screen, hide);
        await expect(button.tap({ position: { x: 5, y: 5 }, timeout: 2_500 }), hide).rejects.toMatchObject({ code: expect.stringMatching(/^(ACTION_FAILED|LOCATOR_NOT_FOUND)$/) });
        expect(await session.screen.evaluate('window.heard'), hide).toEqual([]);
      }
    }, 30_000);


    it('fails a position on an element that hides while its frame slides and its locator still selects it as not visible, without tapping anything', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sliding-test-id');
      const button = session.screen.frameLocator('iframe').getByTestId('inside');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await session.screen.evaluate("(start(), later(300, () => { inside().style.visibility = 'hidden' }), true)");
      await expect(button.tap({ position: { x: 5, y: 5 }, timeout: 2_500 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        message: expect.stringContaining('not visible'),
      });
      expect(await session.screen.evaluate('window.heard')).toEqual([]);
    }, 30_000);

    it('waits out a frame mirrored for a moment while it slides, and taps the position once it is drawn upright again', async () => {
      await using session = await launch(prepared);
      const button = await slid(session.screen, "later(300, () => { frame().style.scale = '-1 1' }), later(2000, () => { frame().style.scale = '' })");
      await button.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([405]);
    }, 30_000);

    it('taps a position on the element that replaces the matched one while its frame slides', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sliding-field');
      const field = session.screen.frameLocator('iframe').getByDisplayValue('Hello');
      await expect.poll(() => field.boundingBox()).not.toBeNull();
      await session.screen.evaluate('(start(), later(300, () => inside().replaceWith(inside().cloneNode(true))), true)');
      await field.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([405]);
    }, 30_000);

    it('taps a position on the element in a frame that replaces its frame while it slides', async () => {
      await using session = await launch(prepared);
      const button = await slid(session.screen, 'later(300, () => frame().replaceWith(frame().cloneNode(true)))');
      await button.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([405]);
    }, 30_000);

    it('taps the element the locator selects once its frame rests, after the elements swap values or names while it slides', async () => {
      await using session = await launch(prepared);
      for (const [route, swap, alpha] of [
        ['/frame-sliding-pair', '{ const [a, b] = frame().contentDocument.querySelectorAll("input"); [a.value, b.value] = [b.value, a.value] }', (screen: WebScreen) => screen.frameLocator('iframe').getByDisplayValue('Alpha')],
        ['/frame-sliding-names', '{ const [a, b] = frame().contentDocument.querySelectorAll("button"); [a.textContent, b.textContent] = [b.textContent, a.textContent] }', (screen: WebScreen) => screen.frameLocator('iframe').getByRole('button', 'Alpha')],
      ] as const) {
        await session.screen.navigate(route);
        const target = alpha(session.screen);
        await expect.poll(() => target.boundingBox()).not.toBeNull();
        await session.screen.evaluate(`(start(), later(300, () => ${swap}), true)`);
        await target.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
        expect(await session.screen.evaluate('window.heard'), route).toEqual(['Alpha']);
      }
    }, 30_000);

    it('taps the element the locator selects after the elements swap values and the original hides while their frame slides', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sliding-pair');
      const alpha = session.screen.frameLocator('iframe').getByDisplayValue('Alpha');
      await expect.poll(() => alpha.boundingBox()).not.toBeNull();
      await session.screen.evaluate('(start(), later(300, () => { const [a, b] = frame().contentDocument.querySelectorAll("input"); [a.value, b.value] = [b.value, a.value]; a.style.visibility = "hidden" }), true)');
      await alpha.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual(['Alpha']);
    }, 30_000);

    it('reports a positioned tap on an element removed while its frame slides as not found, without tapping anything', async () => {
      await using session = await launch(prepared);
      const button = await slid(session.screen, 'later(300, () => inside().remove())');
      await expect(button.tap({ position: { x: 5, y: 5 }, timeout: 2_500 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      expect(await session.screen.evaluate('window.heard')).toEqual([]);
    }, 30_000);

    it('scrolls to an element in a frame that comes to rest below the viewport, and taps the position there', async () => {
      await using session = await launch(prepared);
      await session.screen.navigate('/frame-sinking');
      const button = session.screen.frameLocator('iframe').getByRole('button', 'Inside');
      await expect.poll(() => button.boundingBox()).not.toBeNull();
      await session.screen.evaluate('(start(), true)');
      await button.tap({ position: { x: 5, y: 5 }, timeout: 5_000 });
      expect(await session.screen.evaluate('window.heard')).toEqual([5]);
    }, 30_000);
  });
});
