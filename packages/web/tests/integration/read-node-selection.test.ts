import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testIdSelector, openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { call } from '../helpers/harness.ts';
import { testIdNode } from '../helpers/locators.ts';

let page: DomPage;

beforeAll(async () => {
  page = await openDomPage();
});

afterAll(async () => {
  await page?.close();
});

async function press(key: string): Promise<void> {
  await page.handle.keyboard.press({ key }, call());
}

async function click(testId: string): Promise<void> {
  const [node] = await page.locate(testIdNode(testId));
  await page.handle.perform(node!.ref, { kind: 'tap' }, call());
}

describe('selection', () => {
  it('reports the selected text of the focused input or editing host and nothing for a caret, an unfocused field, or a secure one', async () => {
    await page.setContent(`
      <input data-testid="field" value="release approved">
      <textarea data-testid="note">first line</textarea>
      <div data-testid="editor" contenteditable>release approved</div>
      <input type="password" data-testid="secret" value="hunter2">
    `);

    await page.on(testIdSelector('field'), (el) => {
      el.focus();
      (el as HTMLInputElement).setSelectionRange(8, 16);
    });
    let nodes = await page.nodesByTestId();
    expect(nodes.get('field')).toMatchObject({ value: 'release approved', selection: 'approved', states: { focused: true } });
    expect(nodes.get('note')?.selection).toBeUndefined();
    expect(nodes.get('editor')?.selection).toBeUndefined();

    await page.on(testIdSelector('note'), (el) => {
      el.focus();
      (el as HTMLTextAreaElement).setSelectionRange(6, 10);
    });
    nodes = await page.nodesByTestId();
    expect(nodes.get('note')?.selection).toBe('line');
    expect(nodes.get('field')?.selection).toBeUndefined();

    await click('editor');
    await press('End');
    nodes = await page.nodesByTestId();
    expect(nodes.get('editor')).toMatchObject({ role: 'textbox', value: 'release approved', states: { focused: true } });
    expect(nodes.get('editor')?.selection).toBeUndefined();

    for (let index = 0; index < 'approved'.length; index += 1) await press('Shift+ArrowLeft');
    nodes = await page.nodesByTestId();
    expect(nodes.get('editor')?.selection).toBe('approved');

    await page.on(testIdSelector('secret'), (el) => {
      el.focus();
      (el as HTMLInputElement).select();
    });
    nodes = await page.nodesByTestId();
    expect(nodes.get('secret')?.states?.secure).toBe(true);
    expect(nodes.get('secret')?.value).toBeUndefined();
    expect(nodes.get('secret')?.selection).toBeUndefined();
  });

  it('reports the text selected in a focused editing host inside a shadow root, and nothing for its caret', async () => {
    await page.setContent(`
      <token-editor></token-editor>
      <script>
        document.querySelector('token-editor').attachShadow({ mode: 'open' }).innerHTML = '<div data-testid="editor" contenteditable>Ocean blue</div>';
      </script>
    `);

    await click('editor');
    await press('End');
    expect((await page.nodesByTestId()).get('editor')?.selection).toBeUndefined();

    await press('ControlOrMeta+a');
    expect((await page.nodesByTestId()).get('editor')).toMatchObject({ value: 'Ocean blue', selection: 'Ocean blue', states: { focused: true } });
  });
});
