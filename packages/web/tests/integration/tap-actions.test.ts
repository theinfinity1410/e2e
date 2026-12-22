import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorAction } from '@e2e-dev/core/engine';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { selectorNode } from '../helpers/locators.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

const LOG_CLICKS = `<script>
  window.events = [];
  document.addEventListener('click', (event) => window.events.push('click:' + event.detail + (event.shiftKey ? '+shift' : '')), true);
  document.addEventListener('dblclick', () => window.events.push('dblclick'), true);
</script>`;

function events(): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { events: string[] }).events);
}

function multiTap(selector: string, options: Omit<Extract<LocatorAction, { kind: 'multiTap' }>, 'kind'>): Promise<void> {
  return page.act(selectorNode(selector), { kind: 'multiTap', ...options });
}

describe('multiTap', () => {
  it('clicks count times as one sequence, as a triple click does', async () => {
    await page.setContent(`<button id="go">Go</button>${LOG_CLICKS}`);
    await multiTap('#go', { count: 3 });
    expect(await events()).toEqual(['click:1', 'click:2', 'dblclick', 'click:3']);
  });

  it('selects a whole paragraph with a triple click', async () => {
    await page.setContent('<p id="para">Three little words and more</p><p>Next paragraph</p>');
    await multiTap('#para', { count: 3 });
    expect((await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim()).toBe('Three little words and more');
  });

  it('holds the modifiers for every click', async () => {
    await page.setContent(`<button id="go">Go</button>${LOG_CLICKS}`);
    await multiTap('#go', { count: 4, modifiers: ['Shift'] });
    expect(await events()).toEqual(['click:1+shift', 'click:2+shift', 'dblclick', 'click:3+shift', 'click:4+shift']);
  });
});
