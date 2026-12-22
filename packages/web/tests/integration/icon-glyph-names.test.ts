import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { testPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const PAGE = `
  <style>
    .next::before { content: "\\2192"; }
    .glyph::before { content: "\\f090"; }
    .badge::after { content: attr(data-count) " new"; }
    .close { content: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'/%3E") / "Dismiss"; }
    .unread::after { content: radial-gradient(circle, red 50%, transparent 55%) / "unread"; display: inline-block; width: 10px; height: 10px; }
  </style>
  <button><i class="next"> Next</i></button>
  <button><i class="glyph"> Sign in</i></button>
  <a href="/inbox" class="badge" data-count="3">Inbox</a>
  <a href="/leave" title="Sign out"><i class="glyph"></i></a>
  <a href="/bare"><i class="glyph"></i></a>
  <button>Log<i class="glyph"></i>out</button>
  <a href="/de" lang="de">Straße ändern</a>
  <a href="/tr" lang="tr">ışık ayarları</a>
  <button>비밀&#x200b;번호</button>
  <button><span class="close">Hidden</span></button>
  <button class="unread">Support</button>
  <label class="next">Email <input></label>
  <label><i class="glyph"></i> Phone <input></label>
  <h2 data-testid="don't">Don't "quote" a &gt;&gt; b</h2>
`;

function operation(): EngineCall {
  return call({ timeoutMs: 30_000 });
}

function byRole(role: string, name?: string, exact = true): LocatorExpression {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: role, exact: true },
      ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact } }),
    },
  };
}

function flatten(node: SemanticNode, out: SemanticNode[] = []): SemanticNode[] {
  out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
  return out;
}

describe('names with CSS generated content', () => {
  let app: FixtureApp;
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker | undefined;
  let opened: OpenedHandle | undefined;
  let handle: AnySurface;
  const op = operation();
  const names = (expression: LocatorExpression) => handle.locate(expression, op).then((nodes) => nodes.map((node) => node.name));

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: `${app.url}/login` }, op);
    await (await testPage(handle)).setContent(PAGE);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    await app.close();
  });

  it('reads generated text into a name, reads icon glyphs as spaces, and names a glyph-only link by its title or not at all', async () => {
    const snapshot = await handle.observe({}, op);
    const read = flatten(snapshot.root).filter((node) => node.role === 'button' || node.role === 'link').map((node) => [node.role, node.name]);
    expect(read).toEqual([
      ['button', '→ Next'],
      ['button', 'Sign in'],
      ['link', 'Inbox3 new'],
      ['link', 'Sign out'],
      ['link', undefined],
      ['button', 'Log out'],
      ['link', 'Straße ändern'],
      ['link', 'ışık ayarları'],
      ['button', '비밀\u200b번호'],
      ['button', 'Dismiss'],
      ['button', 'Support unread'],
    ]);
  });

  it('finds each control by the name the tree reports', async () => {
    expect(await names(byRole('button', '→ Next'))).toEqual(['→ Next']);
    expect(await names(byRole('button', 'Sign in'))).toEqual(['Sign in']);
    expect(await names(byRole('link', 'Inbox3 new'))).toEqual(['Inbox3 new']);
    expect(await names(byRole('button', 'Log out'))).toEqual(['Log out']);
    expect(await names(byRole('button', 'Dismiss'))).toEqual(['Dismiss']);
    expect(await names(byRole('button', 'Support unread'))).toEqual(['Support unread']);
  });

  it('matches a substring across a glyph and stays exact where asked', async () => {
    expect(await names(byRole('button', 'sign IN', false))).toEqual(['Sign in']);
    expect(await names(byRole('button', 'Sign'))).toEqual([]);
    expect(await names(byRole('button', 'Next'))).toEqual([]);
    expect(await names(byRole('link', 'new', false))).toEqual(['Inbox3 new']);
    expect(await names(byRole('link', 'STRASSE', false))).toEqual(['Straße ändern']);
    expect(await names(byRole('link', 'IŞIK', false))).toEqual(['ışık ayarları']);
  });

  it('drops a zero-width space or soft hyphen from the query name, as from the name it matches', async () => {
    expect(await names(byRole('button', '비밀\u200b번호'))).toEqual(['비밀\u200b번호']);
    expect(await names(byRole('button', '비밀\u200b번', false))).toEqual(['비밀\u200b번호']);
    expect(await names(byRole('button', '비\u00ad밀번호'))).toEqual(['비밀\u200b번호']);
  });

  it('matches a name with quotes and >> however the query is chained', async () => {
    const quoted = `Don't "quote" a >> b`;
    const first = (source: LocatorExpression): LocatorExpression => ({ kind: 'index', source, index: 'first' });
    const unicode = (kind: 'text' | 'testId', source: string, flags = 'u'): LocatorExpression => ({
      kind: 'query',
      query: { kind, value: { kind: 'regexp', source, flags } },
    });
    expect(await names(first(byRole('heading', quoted)))).toEqual([quoted]);
    expect(await names(first(byRole('heading', `don't "QUOTE"`, false)))).toEqual([quoted]);
    expect(await names({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, name: { kind: 'string', value: "Don't", exact: false }, visible: true } })).toEqual([quoted]);
    expect(await names(first(unicode('text', quoted)))).toEqual([quoted]);
    expect(await names(first(unicode('text', `[']t "quote" a >>`, 'v')))).toEqual([quoted]);
    expect(await names(first(unicode('testId', "^don't$")))).toEqual([quoted]);
  });

  it('keeps generated content out of label text, as getByLabel reads it, and drops a glyph from it', async () => {
    const label = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'label', value: { kind: 'string', value, exact: true } } });
    expect(await names(label('Email'))).toEqual(['→Email']);
    expect(await names(label('Phone'))).toEqual(['Phone']);
  });
});
