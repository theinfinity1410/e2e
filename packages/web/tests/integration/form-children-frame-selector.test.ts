import { afterAll, beforeAll, expect, it } from 'vitest';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

it('builds the iframe frame selector from the form element children, not its named control', async () => {
  await page.setContent(`
    <form>
      <input name="children">
      <iframe srcdoc="<!doctype html><button>Go</button>"></iframe>
    </form>
  `);
  const button = (await page.nodes()).find((node) => node.role === 'button' && node.name === 'Go');
  expect(button?.framePath).toEqual([expect.stringMatching(/iframe:nth-child\(2\)$/)]);
});
