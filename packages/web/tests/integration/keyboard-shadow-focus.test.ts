import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testPage, type TestPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 5_000 });
let worker: AnyWorker;
let opened: OpenedHandle;
let surface: AnySurface;
let page: TestPage;

beforeAll(async () => {
  ({ worker } = await startWorker());
  opened = await openHandle(worker);
  surface = opened.handle;
  await surface.navigate({ url: 'about:blank' }, operation());
  page = await testPage(surface);
});

beforeEach(async () => { await page.goto('about:blank'); });

afterAll(async () => {
  await opened.close();
  await worker.dispose({ signal: AbortSignal.timeout(30_000) });
});

async function focusShadow(shadowMode: ShadowRootMode, markup: string): Promise<void> {
  await page.evaluate(({ mode, html }) => {
    document.body.innerHTML = '<div id="outer"></div>';
    const outer = document.getElementById('outer')!.attachShadow({ mode });
    outer.innerHTML = '<div id="inner"></div>';
    const inner = outer.getElementById('inner')!.attachShadow({ mode });
    inner.innerHTML = html;
    const field = inner.querySelector<HTMLElement>('input,button,[tabindex]')!;
    field.focus();
    field.addEventListener('keydown', () => { document.body.dataset.keys = String(Number(document.body.dataset.keys ?? 0) + 1); });
    field.addEventListener('input', () => { document.body.dataset.value = (field as HTMLInputElement).value; });
  }, { mode: shadowMode, html: markup });
}

describe.each(['open', 'closed'] as const)('%s shadow focus', (mode) => {
  it.each(['<button>Stop</button>', '<input readonly value="kept">', '<input role="combobox" readonly value="kept">'])('refuses a noneditable focused leaf: %s', async (html) => {
    await focusShadow(mode, html);
    await expect(surface.keyboard.type({ text: 'lost', replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.evaluate(() => document.body.getAttribute('data-keys'))).toBeNull();
    expect(await page.evaluate(() => document.body.getAttribute('data-value'))).toBeNull();
  });

  it('types into a nested editable leaf', async () => {
    await focusShadow(mode, '<input value="before">');
    await surface.keyboard.type({ text: 'after', replace: true }, operation());
    expect(await page.evaluate(() => document.body.getAttribute('data-value'))).toBe('after');
  });

  it('retains focused custom widgets that opt into keystrokes', async () => {
    await focusShadow(mode, '<div tabindex="0">Custom widget</div>');
    await surface.keyboard.type({ text: 'a', replace: false }, operation());
    expect(await page.evaluate(() => document.body.getAttribute('data-keys'))).toBe('1');
  });

  it.each(['<button role="combobox button">Seat</button>', '<button role="menuitemradio">Quote</button>', '<button>Stop</button>', '<input type="range">'])('lets keystrokes reach a focused control that is no text field: %s', async (html) => {
    await focusShadow(mode, html);
    await surface.keyboard.type({ text: 'w', replace: false }, operation());
    expect(await page.evaluate(() => document.body.getAttribute('data-keys'))).toBe('1');
  });
});

it('does not mistake the iframe host for an editable control when its read-only field has focus', async () => {
  await page.evaluate(async () => {
    const frame = document.createElement('iframe');
    const loaded = new Promise<void>((resolve) => { frame.addEventListener('load', () => resolve(), { once: true }); });
    frame.srcdoc = '<input id="stop" readonly>';
    document.body.append(frame);
    await loaded;
    frame.contentDocument!.getElementById('stop')!.focus();
  });
  await expect(surface.keyboard.type({ text: 'lost', replace: false }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
});

describe('an iframe editor', () => {
  it('types into the editable body of the frame once it focuses it', async () => {
    await page.setContent('<iframe srcdoc="<body contenteditable></body>"></iframe>');
    const [body] = await surface.locate({ kind: 'custom', type: 'frame', value: 'iframe', source: { kind: 'custom', type: 'selector', value: 'body' } }, operation());
    await surface.perform(body!.ref, { kind: 'focus' }, operation());
    await surface.observe({}, operation());
    const [focused] = await surface.locate({ kind: 'custom', type: 'frame', value: 'iframe', source: { kind: 'custom', type: 'selector', value: 'body' } }, operation());
    expect(focused?.states?.['focused']).toBe(true);
    await surface.keyboard.type({ text: 'Hi', replace: false }, operation());
    expect(await page.evaluate(() => document.querySelector('iframe')!.contentDocument!.body.textContent)).toBe('Hi');
  });

  it('refuses typing and reports the editor unfocused while focus is outside the frame of the editor', async () => {
    await page.setContent('<input id="stop" readonly><iframe srcdoc="<body contenteditable></body>"></iframe>');
    const [stop] = await surface.locate({ kind: 'custom', type: 'selector', value: '#stop' }, operation());
    await surface.perform(stop!.ref, { kind: 'focus' }, operation());
    await surface.observe({}, operation());
    const [body] = await surface.locate({ kind: 'custom', type: 'frame', value: 'iframe', source: { kind: 'custom', type: 'selector', value: 'body' } }, operation());
    expect(body?.states?.['focused']).toBeUndefined();
    await expect(surface.keyboard.type({ text: 'lost', replace: false }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.evaluate(() => document.querySelector('iframe')!.contentDocument!.body.textContent)).toBe('');
  });
});

it('types into a focused listbox or dropdown, which picks the option the text starts', async () => {
  await page.evaluate(() => {
    document.body.innerHTML = '<select size="3"><option>Design</option><option>Engineering</option><option>Support</option></select><select><option>Design</option><option>Support</option></select>';
  });
  for (const index of [0, 1]) {
    await page.evaluate((at) => document.querySelectorAll('select')[at]!.focus(), index);
    await surface.keyboard.type({ text: 'su', replace: false }, operation());
  }
  expect(await page.evaluate(() => [...document.querySelectorAll('select')].map((select) => select.value))).toEqual(['Support', 'Support']);
});

it('types into a field the app replaced between reading focus and checking the focused field', async () => {
  await page.evaluate(() => {
    document.body.innerHTML = '<input>';
    const first = document.querySelector('input')!;
    let rendered = false;
    Object.defineProperty(first, 'tagName', {
      get() {
        if (!rendered) {
          rendered = true;
          queueMicrotask(() => {
            const next = document.createElement('input');
            first.replaceWith(next);
            next.focus();
          });
        }
        return 'INPUT';
      },
    });
    first.focus();
  });
  await surface.keyboard.type({ text: '12', replace: false }, operation());
  expect(await page.evaluate(() => document.querySelector('input')!.value)).toBe('12');
});

it.each([{ kind: 'focus' }, { kind: 'press', key: 'Enter' }] as const)('leaves focus and the key on the focused field when $kind targets an SVG button that cannot take focus', async (action) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<input id="note"><svg width="200" height="50"><g id="zoom" role="button" aria-label="Zoom in"><rect width="60" height="30"></rect></g></svg>';
    const note = document.getElementById('note')!;
    const log = (entry: string): void => { document.body.dataset.log = `${document.body.dataset.log ?? ''}${entry};`; };
    note.addEventListener('keydown', (event) => log(`note got ${event.key}`));
    note.addEventListener('blur', () => log('note blurred'));
    document.getElementById('zoom')!.addEventListener('keydown', (event) => log(`zoom got ${event.key}`));
    note.focus();
  });
  const [zoom] = await surface.locate({ kind: 'custom', type: 'selector', value: '#zoom' }, operation());
  await surface.perform(zoom!.ref, action, operation());
  expect(await page.evaluate(() => [document.activeElement?.id, document.body.dataset.log ?? ''])).toEqual(['note', action.kind === 'press' ? 'note got Enter;' : '']);
});

it('blurs a focused SVG button before focusing a contenteditable, so its focusout has no relatedTarget, as Playwright does', async () => {
  await page.evaluate(() => {
    document.body.innerHTML = '<svg width="160" height="40"><g id="palette" tabindex="0" role="button" aria-label="Pick a color"><rect width="160" height="40"></rect></g></svg><div id="notes" contenteditable>Diagram notes</div>';
    const palette = document.getElementById('palette')!;
    palette.addEventListener('focusout', (event) => { document.body.dataset.related = (event.relatedTarget as Element | null)?.id ?? 'null'; });
    palette.focus();
  });
  const [notes] = await surface.locate({ kind: 'custom', type: 'selector', value: '#notes' }, operation());
  await surface.perform(notes!.ref, { kind: 'focus' }, operation());
  expect(await page.evaluate(() => [document.activeElement?.id, document.body.dataset.related])).toEqual(['notes', 'null']);
});
