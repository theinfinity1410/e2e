import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSemanticsFunction, SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { flatten, openDomPage, type DomPage } from '../helpers/dom-page.ts';

let page: DomPage;

const PAGE = `
  <details><summary>Light</summary><button id="light-in-closed">Light</button></details>
  <details><summary>Shadow</summary><x-host></x-host></details>
  <x-acc><button id="slotted">Slotted</button></x-acc>
  <x-acc-closed><button id="slotted-closed">Slotted closed</button></x-acc-closed>
  <x-sum><button id="in-summary-slot" slot="s">In summary slot</button><button id="in-body-slot">In body slot</button></x-sum>
  <details><summary><x-summary-host></x-summary-host></summary>body</details>
  <details open><summary>Open</summary><x-open-host></x-open-host></details>
  <x-cv-closed><button id="cv-closed">Closed slotted</button></x-cv-closed>
  <x-cv-open><button id="cv-open">Open slotted</button></x-cv-open>
  <x-sum-closed><button id="closed-summary-slot" slot="s">Closed summary slot</button><button id="closed-body-slot">Closed body slot</button></x-sum-closed>
  <x-manual><button id="manual-body">Manual body</button><button id="manual-summary">Manual summary</button></x-manual>
  <details><summary>First</summary><summary><button id="second-summary">Second summary</button></summary></details>
  <details><div><summary><button id="nested-summary">Nested summary</button></summary></div><summary><button id="direct-summary">Direct summary</button></summary></details>
  <x-svg-slot><button id="svg-named" slot="s">Past an SVG slot</button></x-svg-slot>
  <x-dup-slot><button id="dup-named" slot="d">First of two slots</button></x-dup-slot>
  <x-svg-first><button id="svg-first">Past an SVG slot, folded</button></x-svg-first>
  <x-nul-slot><button id="nul-named">Named with a NUL</button></x-nul-slot>
  <details id="foreign-summary-details"><button id="foreign-summary-body">Foreign summary body</button></details>
  <div id="foreign-host"></div>
  <style>.expanded::details-content { content-visibility: visible; }</style>
  <details class="expanded"><summary>CSS accordion</summary><button id="expanded-light">Expanded light</button><x-expanded-host></x-expanded-host></details>
  <x-cv-contents-closed><button id="cv-contents-closed">Contents closed</button></x-cv-contents-closed>
  <x-cv-contents-open><button id="cv-contents-open">Contents open</button></x-cv-contents-open>
  <x-cv-inline-closed><button id="cv-inline-closed">Inline closed</button></x-cv-inline-closed>
  <x-cv-contents-direct></x-cv-contents-direct>
  <x-acc-shown><button id="slotted-shown">Slotted shown</button></x-acc-shown>
  <x-acc-shown-closed><button id="slotted-shown-closed">Slotted shown closed</button></x-acc-shown-closed>
  <table><tr><td style="content-visibility:hidden"><button id="cv-td">Cell button</button></td></tr></table>
  <table><tr style="content-visibility:hidden"><td><button id="cv-tr">Row button</button></td></tr></table>
  <div style="display:contents;content-visibility:hidden">Loose text under a box-less wrapper</div>
  <style>.laid-out::details-content { display: contents; }</style>
  <details class="laid-out"><summary>Laid out</summary><button id="laid-out-light">Laid out light</button><x-laid-out-host></x-laid-out-host></details>
  <table style="content-visibility:hidden"><tr><td><button id="cv-table">Table button</button></td></tr></table>
  <x-cv-table-closed><button id="cv-table-closed">Table slotted</button></x-cv-table-closed>
  <div style="display:inline-table;content-visibility:hidden"><button id="cv-inline-table">Inline table button</button></div>
  <ruby style="content-visibility:hidden"><button id="cv-ruby">Ruby button</button></ruby>
  <ul><li style="display:inline list-item;content-visibility:hidden"><button id="cv-inline-li">Inline item button</button></li></ul>
  <svg style="content-visibility:hidden" width="100" height="40"><a href="#" id="cv-svg-link"><text x="5" y="20">Svg link</text></a></svg>
  <span style="display:inline-block;content-visibility:hidden;width:120px;height:30px"><button id="cv-inline-block">Inline block button</button></span>
  <button aria-label="Inline button" style="display:inline;content-visibility:hidden"><span id="cv-button-span">Inside an inline button</span></button>
  <button aria-label="Ruby button" style="display:ruby;content-visibility:hidden"><span id="cv-ruby-button-span">Inside a ruby button</span></button>
  <fieldset style="display:contents;content-visibility:hidden"><button id="cv-fieldset-contents">Fieldset contents</button></fieldset>
  <svg width="100" height="40"><svg style="content-visibility:hidden"><a href="#" id="cv-inner-svg-link"><text x="5" y="20">Inner svg link</text></a></svg></svg>
  <svg width="200" height="60"><foreignObject width="200" height="60"><svg style="content-visibility:hidden" width="100" height="40"><a href="#" id="cv-fo-svg-link"><text x="5" y="20">Foreign object svg link</text></a></svg></foreignObject></svg>
  <svg width="100" height="40"><svg style="display:block;content-visibility:hidden"><a href="#" id="cv-inner-block-svg-link"><text x="5" y="20">Inner block svg link</text></a></svg></svg>
  <x-ns-slot><button id="ns-slot">Namespaced slot attribute</button></x-ns-slot>
  <x-ns-name><button id="ns-name" slot="y">Namespaced slot name</button></x-ns-name>
  <fieldset id="cv-fieldset" style="display:inline;content-visibility:hidden">Loose fieldset text<button id="cv-fieldset-inline">Inline fieldset button</button></fieldset>
  <script>
    const define = (name, mode, html) => customElements.define(name, class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode }).innerHTML = html; }
    });
    define('x-host', 'open', '<button id="shadow-in-closed">Shadow</button>');
    define('x-acc', 'open', '<details><summary>Acc</summary><slot></slot></details>');
    define('x-acc-closed', 'closed', '<details><summary>Acc</summary><slot></slot></details>');
    define('x-sum', 'open', '<details><summary><slot name="s"></slot></summary><slot></slot></details>');
    define('x-summary-host', 'open', '<button id="shadow-in-summary">In summary</button>');
    define('x-open-host', 'open', '<button id="shadow-in-open">In open</button>');
    const skipping = '<div style="content-visibility:hidden;width:200px;height:40px"><slot></slot></div>';
    define('x-cv-closed', 'closed', skipping);
    define('x-cv-open', 'open', skipping);
    define('x-svg-slot', 'closed', '<details><summary>Svg</summary><svg><slot name="s"></slot></svg></details><slot name="s"></slot>');
    define('x-svg-first', 'closed', '<svg><slot></slot></svg><details><summary>Svg first</summary><slot></slot></details>');
    customElements.define('x-nul-slot', class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'closed' });
        root.innerHTML = '<details><summary>Nul</summary><slot></slot></details><slot></slot>';
        const [folded, shown] = root.querySelectorAll('slot');
        folded.setAttribute('name', '\\uFFFD');
        shown.setAttribute('name', '\\u0000');
        this.querySelector('#nul-named').setAttribute('slot', '\\u0000');
      }
    });
    const foreignDetails = document.querySelector('#foreign-summary-details');
    const htmlSummary = document.createElement('summary');
    htmlSummary.innerHTML = '<button id="html-summary-after-foreign">HTML summary after a foreign one</button>';
    foreignDetails.prepend(document.createElementNS('urn:e2e:not-html', 'summary'), htmlSummary);
    define('x-dup-slot', 'closed', '<details><summary>Dup</summary><slot name="d"></slot></details><slot name="d"></slot>');
    const foreign = document.createElementNS('urn:e2e:not-html', 'details');
    foreign.innerHTML = '<button id="in-foreign-details">In foreign details</button>';
    document.querySelector('#foreign-host').append(foreign);
    define('x-sum-closed', 'closed', '<details><summary><slot name="s"></slot></summary><slot></slot></details>');
    define('x-expanded-host', 'open', '<button id="expanded-shadow">Expanded shadow</button>');
    // content-visibility skips the contents of an element with a box it can contain; these have none.
    define('x-cv-contents-closed', 'closed', '<div style="content-visibility:hidden;display:contents"><slot></slot></div>');
    define('x-cv-contents-open', 'open', '<div style="content-visibility:hidden;display:contents"><slot></slot></div>');
    const shownBody = '<style>details::details-content { content-visibility: visible; }</style><details><summary>Shown</summary><slot></slot></details>';
    define('x-acc-shown', 'open', shownBody);
    define('x-acc-shown-closed', 'closed', shownBody);
    define('x-cv-contents-direct', 'open', '<div style="content-visibility:hidden;display:contents"><button id="cv-contents-direct">Contents direct</button></div>');
    define('x-cv-inline-closed', 'closed', '<span style="content-visibility:hidden"><slot></slot></span>');
    define('x-laid-out-host', 'open', '<button id="laid-out-shadow">Laid out shadow</button>');
    customElements.define('x-ns-slot', class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: 'closed' }).innerHTML = '<details><summary>Ns</summary><slot name="x"></slot></details><slot></slot>';
        this.querySelector('#ns-slot').setAttributeNS('urn:e2e:not-html', 'slot', 'x');
      }
    });
    customElements.define('x-ns-name', class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'closed' });
        root.innerHTML = '<details><summary>Ns name</summary><slot></slot></details><slot name="y"></slot>';
        root.querySelector('slot').setAttributeNS('urn:e2e:not-html', 'name', 'y');
      }
    });
    define('x-cv-table-closed', 'closed', '<table style="content-visibility:hidden"><tr><td><slot></slot></td></tr></table>');
    customElements.define('x-manual', class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'closed', slotAssignment: 'manual' });
        root.innerHTML = '<svg><slot></slot></svg><details><summary><slot id="label"></slot></summary><slot id="body"></slot></details>';
        root.getElementById('label').assign(this.querySelector('#manual-summary'));
        root.getElementById('body').assign(this.querySelector('#manual-body'));
      }
    });
  </script>
`;

beforeAll(async () => {
  page = await openDomPage();
  await page.setContent(PAGE);
});

afterAll(async () => {
  await page?.close();
});

async function isHidden(on: DomPage, selector: string): Promise<boolean> {
  return (await on.readNode(selector)).states.hidden;
}

describe('visibility across shadow boundaries, in the flat tree', () => {
  it.each([
    ['a light button under closed details', '#light-in-closed', true],
    ['a shadow button under closed details', '#shadow-in-closed', true],
    ['a button slotted into closed details in an open root', '#slotted', true],
    ['a button slotted into closed details in a closed root', '#slotted-closed', true],
    ['a button slotted into the summary of closed details', '#in-summary-slot', false],
    ['a button slotted into the body of closed details', '#in-body-slot', true],
    ['a shadow button in the summary of closed details', '#shadow-in-summary', false],
    ['a shadow button under open details', '#shadow-in-open', false],
    ['a button slotted under content-visibility: hidden in a closed root', '#cv-closed', true],
    ['a button slotted under content-visibility: hidden in an open root', '#cv-open', true],
    ['a button slotted by name into the summary of closed details in a closed root', '#closed-summary-slot', false],
    ['a button slotted into the body of closed details in a closed root', '#closed-body-slot', true],
    ['a button assigned by hand into the summary of closed details in a closed root', '#manual-summary', false],
    ['a button assigned by hand into the body of closed details in a closed root', '#manual-body', true],
    ['a button in a second summary of closed details', '#second-summary', true],
    ['a button in a summary that is not a child of closed details', '#nested-summary', true],
    ['a button in the first child summary of closed details, after a nested one', '#direct-summary', false],
    ['a button slotted into an HTML slot of a closed root, past an SVG element named slot under closed details', '#svg-named', false],
    ['a button slotted into the first of two slots of its name in a closed root, under closed details', '#dup-named', true],
    ['a button slotted into an HTML slot under closed details in a closed root, after an SVG element named slot', '#svg-first', true],
    ['a button slotted by a name holding U+0000 into a shown slot of a closed root', '#nul-named', false],
    ['a button in the first HTML summary of closed details, after a summary element that is not HTML', '#html-summary-after-foreign', false],
    ['a button in the body of closed details whose first child is a summary element that is not HTML', '#foreign-summary-body', true],
    ['a light button in closed details whose body CSS shows', '#expanded-light', false],
    ['a shadow button in closed details whose body CSS shows', '#expanded-shadow', false],
    ['a button slotted under content-visibility: hidden on display: contents in a closed root', '#cv-contents-closed', false],
    ['a button slotted under content-visibility: hidden on display: contents in an open root', '#cv-contents-open', false],
    ['a button slotted under content-visibility: hidden on an inline element in a closed root', '#cv-inline-closed', false],
    ['a shadow button under content-visibility: hidden on display: contents', '#cv-contents-direct', false],
    ['a button in a table row with content-visibility: hidden', '#cv-tr', false],
    ['a button slotted into closed details whose body CSS shows, in an open root', '#slotted-shown', false],
    ['a button slotted into closed details whose body CSS shows, in a closed root', '#slotted-shown-closed', false],
    ['a button under a details element that is not HTML', '#in-foreign-details', false],
    ['a light button in closed details whose body is laid out as display: contents', '#laid-out-light', false],
    ['a shadow button in closed details whose body is laid out as display: contents', '#laid-out-shadow', false],
    ['a button in a table with content-visibility: hidden', '#cv-table', false],
    ['a button slotted under a table with content-visibility: hidden in a closed root', '#cv-table-closed', false],
    ['a button under an inline table with content-visibility: hidden', '#cv-inline-table', false],
    ['a button under ruby with content-visibility: hidden', '#cv-ruby', false],
    ['a button under an inline list item with content-visibility: hidden', '#cv-inline-li', false],
    ['a link in an inline svg with content-visibility: hidden', '#cv-svg-link', true],
    ['a button under an inline block with content-visibility: hidden', '#cv-inline-block', true],
    ['text in an inline button with content-visibility: hidden', '#cv-button-span', true],
    ['text in a ruby button with content-visibility: hidden', '#cv-ruby-button-span', true],
    ['a link in an svg in a foreignObject, with content-visibility: hidden on that svg', '#cv-fo-svg-link', true],
    ['a link in a block svg nested in another, with content-visibility: hidden on the inner one', '#cv-inner-block-svg-link', false],
    ['a button whose slot attribute is in a namespace, so it goes to the default slot of a closed root', '#ns-slot', false],
    ['a button slotted by name past a slot whose name attribute is in a namespace, in a closed root', '#ns-name', false],
    ['a button in a display: contents fieldset with content-visibility: hidden', '#cv-fieldset-contents', false],
    ['a link in an svg nested in another, with content-visibility: hidden on the inner one', '#cv-inner-svg-link', false],
  ])('%s', async (_case, selector, hidden) => {
    expect(await isHidden(page, selector)).toBe(hidden);
  });

  it('lists only the buttons that render in the agent tree', async () => {
    const { root } = await page.observe();
    const buttons = flatten(root).filter((node) => node.role === 'button').map((node) => node.name);
    expect(buttons).toEqual(['In summary slot', 'In summary', 'In open', 'Closed summary slot', 'Manual summary', 'Direct summary', 'Past an SVG slot', 'Named with a NUL', 'HTML summary after a foreign one', 'In foreign details', 'Expanded light', 'Expanded shadow', 'Contents closed', 'Contents open', 'Inline closed', 'Contents direct', 'Slotted shown', 'Slotted shown closed', 'Row button', 'Laid out light', 'Laid out shadow', 'Table button', 'Table slotted', 'Inline table button', 'Ruby button', 'Inline item button', 'Inline button', 'Ruby button', 'Fieldset contents', 'Namespaced slot attribute', 'Namespaced slot name']);
    expect(flatten(root).some((node) => [node.name, node.text].some((text) => text?.includes('Loose text under a box-less wrapper')))).toBe(true);
  });

  it('nests what a host slots under the shadow element its slot sits in, in the agent tree', async () => {
    const other = await page.another();
    await other.setContent(`
      <confirm-dialog><p>This removes all 12 boards.</p><button>Delete</button><button slot="nowhere">Never shown</button></confirm-dialog>
      <chart-card><button>Zoom in</button></chart-card>
      <script>
        customElements.define('confirm-dialog', class extends HTMLElement {
          constructor() {
            super();
            this.attachShadow({ mode: 'closed' }).innerHTML =
              '<div role="dialog" aria-label="Delete project?"><h2>Delete project?</h2><slot></slot><button>Cancel</button></div>';
          }
        });
        customElements.define('chart-card', class extends HTMLElement {
          constructor() {
            super();
            this.attachShadow({ mode: 'open' }).innerHTML =
              '<svg width="200" height="100"><foreignObject width="200" height="100"><slot></slot><button>Chart internals</button></foreignObject></svg>';
          }
        });
      </script>
    `);
    const { root } = await other.observe();
    expect(root.children?.map((node) => node.role)).toEqual(['dialog', 'image']);
    expect(root.children?.[0]?.children?.map((node) => [node.role, node.name ?? node.text])).toEqual([
      ['heading', 'Delete project?'],
      [undefined, 'This removes all 12 boards.'],
      ['button', 'Delete'],
      ['button', 'Cancel'],
    ]);
    expect(root.children?.[1]?.children?.map((node) => [node.role, node.name])).toEqual([
      ['button', 'Zoom in'],
      ['button', 'Chart internals'],
    ]);
    await other.close();
  });

  it('hides a button under a closed details adopted from another frame', async () => {
    const other = await page.another();
    await other.setContent('<iframe srcdoc="<details><summary>Adopted</summary><button id=adopted>Adopted</button></details>"></iframe>');
    await other.evaluate(() => {
      const source = document.querySelector('iframe')!.contentDocument!;
      Object.assign(window, { adopted: [...source.querySelectorAll('details, details *')] });
      document.body.append(source.querySelector('details')!);
    });
    expect(await other.evaluate(() => [...document.querySelectorAll('details, details *')].filter((el) => el instanceof HTMLElement).length)).toBe(0);
    expect(await isHidden(other, '#adopted')).toBe(true);
    await other.evaluate(() => document.querySelector('details')!.setAttribute('open', ''));
    expect(await isHidden(other, '#adopted')).toBe(false);
    await other.close();
  });

  it('reads the slots of a closed root once per read, however many children its host slots', async () => {
    const other = await page.another();
    const rows = Array.from({ length: 1000 }, (_, index) => `<span slot="s${index}">Row</span>`).join('') + '<span>Row</span>'.repeat(1000);
    const slots = Array.from({ length: 1000 }, (_, index) => `<slot name="s${index}"></slot>`).join('') + '<slot></slot>';
    await other.setContent(`<many-host>${rows}</many-host><script>
      customElements.define('many-host', class extends HTMLElement {
        constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<div>${slots}</div>'; }
      });
    </script>`);
    const cdp = other.handle.target(undefined).page;
    await cdp.callFunction(cdp.mainFrame, `function () {
      const counts = { scans: 0, lists: 0 };
      globalThis.counts = counts;
      const scan = HTMLSlotElement.prototype.assignedElements;
      HTMLSlotElement.prototype.assignedElements = function (options) {
        counts.scans += 1;
        return scan.call(this, options);
      };
      const list = ShadowRoot.prototype.querySelectorAll;
      ShadowRoot.prototype.querySelectorAll = function (selectors) {
        if (selectors === 'slot') counts.lists += 1;
        return list.call(this, selectors);
      };
    }`, []);
    await other.observe();
    const counts = (await cdp.callFunction(cdp.mainFrame, 'function () { return globalThis.counts; }', [])).value as { scans: number; lists: number };
    expect(counts.lists).toBe(1);
    expect(counts.scans).toBeLessThanOrEqual(1001);
    await other.close();
  });

  it('looks for the summary of a wide closed details once per read', async () => {
    const other = await page.another();
    await other.setContent(`<details>${'<span>Row</span>'.repeat(2000)}</details>`);
    const cdp = other.handle.target(undefined).page;
    await cdp.callFunction(cdp.mainFrame, `function () {
      const counter = { reads: 0 };
      globalThis.counter = counter;
      for (const name of ['children', 'firstElementChild', 'nextElementSibling']) {
        const property = Object.getOwnPropertyDescriptor(Element.prototype, name) ?? Object.getOwnPropertyDescriptor(Document.prototype, name);
        Object.defineProperty(Element.prototype, name, {
          configurable: true,
          get() {
            if (this.localName === 'details' || this.parentElement?.localName === 'details') counter.reads += 1;
            return property.get.call(this);
          },
        });
      }
    }`, []);
    await other.observe();
    const reads = (await cdp.callFunction(cdp.mainFrame, 'function () { return globalThis.counter.reads; }', [])).value as number;
    expect(reads).toBeLessThanOrEqual(3 * 2000);
    await other.close();
  });

  it('never looks for the summary of an open details, so reading its children one call each stays linear', async () => {
    const other = await page.another();
    await other.setContent(`<details open>${'<button>Row</button>'.repeat(100)}</details>`);
    await other.evaluate(() => {
      const counter = { reads: 0 };
      (globalThis as unknown as { counter: typeof counter }).counter = counter;
      for (const name of ['firstElementChild', 'nextElementSibling'] as const) {
        const property = Object.getOwnPropertyDescriptor(Element.prototype, name)!;
        Object.defineProperty(Element.prototype, name, {
          configurable: true,
          get(this: Element) {
            if (this.localName === 'details' || this.parentElement?.localName === 'details') counter.reads += 1;
            return property.get!.call(this);
          },
        });
      }
    });
    await other.evaluate(({ source, options }) => {
      const read = (new Function(`return ${source}`) as () => (element: Element, opts: typeof options) => unknown)();
      for (const button of document.querySelectorAll('details > button')) read(button, options);
    }, {
      source: readSemanticsFunction.toString(),
      options: { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'node' } },
    });
    expect(await other.evaluate(() => (globalThis as unknown as { counter: { reads: number } }).counter.reads)).toBeLessThanOrEqual(5 * 100);
    await other.close();
  });

  it('reads a table cell with content-visibility: hidden as skipping what is in it', async () => {
    expect(await isHidden(page, '#cv-td')).toBe(true);
  });

  it('reads an inline fieldset with content-visibility: hidden as skipping what is in it', async () => {
    expect(await isHidden(page, '#cv-fieldset-inline')).toBe(true);
    expect(await page.on('#cv-fieldset', (element) => element.innerText)).toBe('');
    const { root } = await page.observe();
    expect(flatten(root).some((node) => [node.name, node.text].some((text) => text?.includes('Loose fieldset text')))).toBe(false);
  });

  it('does not walk into an inline fieldset with content-visibility: hidden while building the agent tree', async () => {
    const other = await page.another();
    await other.setContent(`<button>Before</button><fieldset id="skipped" style="display:inline;content-visibility:hidden">${'<button>Row</button>'.repeat(200)}</fieldset>`);
    const cdp = other.handle.target(undefined).page;
    await cdp.callFunction(cdp.mainFrame, `function () {
      const counter = { styled: 0 };
      globalThis.counter = counter;
      const skipped = document.getElementById('skipped');
      const style = window.getComputedStyle;
      window.getComputedStyle = function (el, pseudo) {
        if (el !== skipped && skipped.contains(el)) counter.styled += 1;
        return style.call(window, el, pseudo);
      };
    }`, []);
    await other.observe();
    const styled = (await cdp.callFunction(cdp.mainFrame, 'function () { return globalThis.counter.styled; }', [])).value as number;
    expect(styled).toBe(0);
    await other.close();
  });
});
