import { expect, it } from 'vitest';
import { openDomPage } from '../helpers/dom-page.ts';

const PAGE = `<!doctype html><html lang="en"><head><title>Acme Notes</title></head><body>
  <div role="alert" data-testid="app-alert">Acme Notes</div>
  <next-route-announcer></next-route-announcer>
  <script>
    document.querySelector('next-route-announcer').attachShadow({ mode: 'open' }).innerHTML =
      '<div id="__next-route-announcer__" role="alert" aria-live="assertive" style="position:absolute;width:1px;height:1px;overflow:hidden"></div>';
  </script>
</body></html>`;

it('omits the announcer empty or populated and keeps the app alert', async () => {
  const page = await openDomPage();
  try {
    await page.setContent(PAGE);
    for (const text of ['', 'Acme Notes']) {
      await page.on('#__next-route-announcer__', (element, value) => {
        element.textContent = value ?? null;
      }, text);
      expect((await page.nodes()).filter((node) => node.role === 'alert')).toMatchObject([{ name: 'Acme Notes', testId: 'app-alert' }]);
    }
    expect(await page.on('#__next-route-announcer__', (element) => element.innerText)).toBe('Acme Notes');
  } finally {
    await page.close();
  }
});
