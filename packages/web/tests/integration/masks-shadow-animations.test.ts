import { afterAll, beforeAll, expect, it } from 'vitest';
import { placeMasks, removeMasks } from '@e2e-dev/dom';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage({ viewport: { width: 400, height: 300 } });
});

afterAll(async () => {
  await page?.close();
});

it('holds an endless animation inside a shadow root before its start while masks are placed, and resumes it after', async () => {
  await page.setContent('<div id="host"></div>');
  await page.evaluate(() => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    input.type = 'password';
    shadow.append(input);
    const animation = input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], { duration: 1_000, iterations: Infinity });
    animation.currentTime = 500;
    Object.assign(window, { passwordAnimation: animation });
  });
  const animation = () => page.evaluate(() => {
    const running = (window as unknown as { passwordAnimation: Animation }).passwordAnimation;
    return { playState: running.playState, transform: getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('input')!).transform };
  });
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect((await animation()).transform).toBe('none');
  expect((await page.evaluate(removeMasks, 'input[type=password i]')).boxes).toBe(state.boxes);
  expect((await animation()).playState).toBe('running');
});

it('draws an endless CSS animation that fills backwards without the animation while masks are placed, and resumes it after', async () => {
  await page.setContent(`<style>
    .dot { display: inline-block; animation: blink 1.2s infinite both }
    #second { animation-delay: -0.3s }
    @keyframes blink { 0%, 100% { opacity: 0 } 50% { opacity: 1 } }
  </style><span class="dot" id="first">LIVE</span><span class="dot" id="second">.</span><input type="password">`);
  const opacities = () => page.evaluate(() => ['first', 'second'].map((id) => getComputedStyle(document.getElementById(id)!).opacity));
  await page.evaluate(placeMasks, 'input[type=password i]');
  expect(await opacities()).toEqual(['1', '1']);
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect(await page.evaluate(() => document.getAnimations().map((animation) => ({ fill: animation.effect!.getTiming().fill, playState: animation.playState })))).toEqual([
    { fill: 'both', playState: 'running' },
    { fill: 'both', playState: 'running' },
  ]);
});

it('resumes an endless CSS animation where it was once masks are removed, still under the page\'s animation-play-state', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block; animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div><input type="password">`);
  const marquee = () => page.evaluate(() => {
    const animation = document.getElementById('marquee')!.getAnimations()[0]!;
    return { time: Number(animation.currentTime), playState: animation.playState };
  });
  await page.evaluate(() => {
    document.getElementById('marquee')!.getAnimations()[0]!.currentTime = 50_000;
  });
  await page.evaluate(placeMasks, 'input[type=password i]');
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect((await marquee()).time).toBeGreaterThanOrEqual(50_000);
  await page.evaluate(() => document.getElementById('ticker')!.classList.add('paused'));
  expect((await marquee()).playState).toBe('paused');
});

it('keeps an endless CSS animation paused once masks are removed when the page paused it in the same task as the masks', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block; animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div><input type="password">`);
  await expect.poll(() => page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.pending)).toBe(false);
  await page.evaluate(`(() => { document.getElementById('ticker').classList.add('paused'); (${placeMasks.toString()})('input[type=password i]'); })()`);
  await page.evaluate(removeMasks, 'input[type=password i]');
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.playState)).toBe('paused');
});

it('finishes a finite CSS animation the page paused before its start while masks are placed', async () => {
  await page.setContent(`<style>
    #card { animation: reveal 1s both; animation-play-state: paused }
    @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
  </style><div id="card">plan</div><input type="password">`);
  const opacity = () => page.evaluate(() => getComputedStyle(document.getElementById('card')!).opacity);
  expect(await opacity()).toBe('0');
  await page.evaluate(placeMasks, 'input[type=password i]');
  expect(await opacity()).toBe('1');
  await page.evaluate(removeMasks, 'input[type=password i]');
});

it('leaves a scroll-driven animation at the progress its scroller gives it while masks are placed', async () => {
  await page.setContent(`<style>
    body { margin: 0 }
    #bar { position: fixed; top: 0; left: 0; width: 100%; height: 8px; transform-origin: 0 50%; animation: grow linear both; animation-timeline: scroll(root block); }
    @keyframes grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
  </style><div id="bar"></div><input type="password" style="position: absolute; top: 20px"><div style="height: 2300px"></div>`);
  await page.evaluate(() => scrollTo(0, 1_000));
  const transform = () => page.evaluate(() => getComputedStyle(document.getElementById('bar')!).transform);
  await expect.poll(transform).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect(await transform()).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  await page.evaluate(removeMasks, 'input[type=password i]');
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(transform).toBe('matrix(0, 0, 0, 1, 0, 0)');
});
