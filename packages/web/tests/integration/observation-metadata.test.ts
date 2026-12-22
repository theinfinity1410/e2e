import { afterAll, beforeAll, expect, it } from 'vitest';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';
import { call } from '../helpers/harness.ts';

const NAME = 'Zażółć "gęślą" jaźń \\ 🙂 日本語';

let host: DomPage;

beforeAll(async () => { host = await openDomPage(); });
afterAll(async () => { await host?.close(); });

type Override = 'stringify' | 'bound-stringify' | 'object-toJSON' | 'array-toJSON' | 'function-toString' | 'delete-toBase64' | 'replace-toBase64' | 'replace-TextEncoder' | 'replace-encode' | 'throwing-toBase64';

async function expectReadAndActed(override: Override): Promise<void> {
  const page = await host.another();
  try {
    await page.setContent(`<button onclick="this.textContent = 'Clicked'">${NAME}</button>
      <input type="password" aria-label="Password" value="withheld-secret">`);
    await page.evaluate((kind) => {
      const bytes = Uint8Array.prototype as { toBase64?: unknown };
      if (kind === 'stringify') JSON.stringify = () => '{"nodes":[],"ids":[],"truncated":false}';
      else if (kind === 'bound-stringify') {
        // oxlint-disable-next-line no-extra-bind -- Bound replacements stringify like anonymous native functions.
        JSON.stringify = (() => 'not JSON').bind(null);
      } else if (kind === 'function-toString') {
        // oxlint-disable-next-line no-extend-native -- Serializer detection must survive application overrides too.
        Function.prototype.toString = () => { throw new Error('disabled'); };
      } else if (kind === 'object-toJSON' || kind === 'array-toJSON') {
        // oxlint-disable-next-line no-extend-native -- applications can add toJSON to Object or Array prototypes
        Object.defineProperty(kind === 'object-toJSON' ? Object.prototype : Array.prototype, 'toJSON', {
          value: () => 'not metadata', configurable: true,
        });
      } else if (kind === 'delete-toBase64') delete bytes.toBase64;
      else if (kind === 'replace-toBase64') bytes.toBase64 = function toBase64() { return 'forged'; };
      else if (kind === 'replace-TextEncoder') {
        globalThis.TextEncoder = class { encode() { return new Uint8Array([1]); } } as unknown as typeof TextEncoder;
      } else if (kind === 'replace-encode') {
        TextEncoder.prototype.encode = function encode() { return new Uint8Array([1]); };
      } else if (kind === 'throwing-toBase64') {
        // oxlint-disable-next-line no-extend-native -- The fixture reproduces application prototype overrides.
        Object.defineProperty(Uint8Array.prototype, 'toBase64', { get() { throw new Error('disabled'); }, configurable: true });
      }
    }, override);

    const { root, truncated } = await page.observe();

    expect(truncated).toBeUndefined();
    expect(root.children).toMatchObject([{ role: 'button', name: NAME }, { name: 'Password', states: { secure: true } }]);
    expect(JSON.stringify(root)).not.toContain('withheld-secret');
    await page.handle.perform(root.children![0]!.ref, { kind: 'tap' }, call());
    expect(await page.on('button', (button) => button.textContent)).toBe('Clicked');

    await page.evaluate(() => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<button>Inside</button>';
      frame.addEventListener('load', resolve, { once: true });
      document.body.append(frame);
    }).then(() => undefined));
    expect((await page.nodes()).map((node) => node.name)).toEqual(expect.arrayContaining(['Clicked', 'Inside']));
  } finally {
    await page.close();
  }
}

it.each<Override>([
  'function-toString',
  'delete-toBase64',
  'replace-toBase64',
  'replace-TextEncoder',
  'replace-encode',
  'throwing-toBase64',
])('reads the page and acts on it when the app overrides %s', expectReadAndActed);

it.each<Override>([
  'stringify',
  'bound-stringify',
  'object-toJSON',
  'array-toJSON',
])('reads the page and acts on it when the app overrides JSON serialization with %s', expectReadAndActed);
