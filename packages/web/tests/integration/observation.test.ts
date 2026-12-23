import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type TestPage } from '../helpers/harness.ts';

let server: Server;
let origin: string;
let worker: AnyWorker;
let label = 'First document';

const PAGES: Readonly<Record<string, () => string>> = {
  '/framed': () => '<button>Main button</button><iframe title="Controls" src="/child"></iframe>',
  '/child': () => '<button>Child button</button>',
  '/strict': () => `<button>${label}</button><iframe title="Controls" srcdoc="<button>Child button</button>"></iframe>`,
};

beforeAll(async () => {
  server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://host');
    response.writeHead(200, {
      'content-type': 'text/html',
      ...(pathname === '/strict' ? { 'content-security-policy': "default-src 'none'; script-src 'none'" } : {}),
    });
    response.end(PAGES[pathname]?.() ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ({ worker } = await startWorker({ app: { url: origin } }));
});

afterAll(async () => {
  await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function withPage(route: string, body: (page: TestPage, handle: AnySurface) => Promise<void>): Promise<void> {
  const opened = await openHandle(worker);
  try {
    const page = await testPage(opened.handle);
    await page.goto(`${origin}${route}`);
    await body(page, opened.handle);
  } finally {
    vi.restoreAllMocks();
    await opened.close();
  }
}

it.each(['main', 'child'] as const)('reads the page and its frame whole while the %s document changes its URL in place', async (changed) => {
  await withPage('/framed', async (page, handle) => {
    const { connection } = handle.target(undefined).page;
    const send = connection.send.bind(connection);
    let changes = 0;
    let mutating = false;
    vi.spyOn(connection, 'send').mockImplementation(async (method, params, sessionId) => {
      const answer = await send(method, params, sessionId);
      if (!mutating && method === 'Runtime.callFunctionOn' && changes < 2) {
        changes += 1;
        const step = changes;
        mutating = true;
        try {
          await page.evaluate(({ target, current }) => {
            const view = target === 'main' ? window : document.querySelector('iframe')!.contentWindow!;
            if (current === 1) view.history.replaceState(null, '', '?changed=1');
            else view.location.hash = 'section';
          }, { target: changed, current: step });
        } finally {
          mutating = false;
        }
      }
      return answer;
    });

    const snapshot = await handle.observe({}, call());

    expect(changes).toBe(2);
    const tree = JSON.stringify(snapshot.root);
    expect(tree).toContain('Main button');
    expect(tree).toContain('Child button');
    expect(snapshot.truncated).toBeUndefined();
  });
});

it('observes a page under a strict CSP, its srcdoc frame included, and again after a change in place and a reload', async () => {
  await withPage('/strict', async (page, handle) => {
    const read = async () => JSON.stringify((await handle.observe({}, call())).root);
    const first = await read();
    expect(first).toContain('First document');
    expect(first).toContain('Child button');

    await page.evaluate(() => {
      document.querySelector('button')!.textContent = 'Updated in place';
      document.querySelector('iframe')!.remove();
    });
    const updated = await read();
    expect(updated).toContain('Updated in place');
    expect(updated).not.toContain('Child button');

    label = 'Reloaded document';
    await page.goto(`${origin}/strict`);
    const reloaded = await read();
    expect(reloaded).toContain('Reloaded document');
    expect(reloaded).toContain('Child button');
  });
});
