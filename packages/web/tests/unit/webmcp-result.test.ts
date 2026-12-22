import { afterEach, describe, expect, it, vi } from 'vitest';
import { translateCdpError } from '../../src/chromium/errors.ts';
import { askModelContext, webMcpAnswer, webMcpOf, type WebMcp } from '../../src/webmcp.ts';
import { testStep } from '../helpers/harness.ts';

const cycle: { self?: unknown } = {};
cycle.self = cycle;

const RESULTS: Readonly<Record<string, unknown>> = {
  object: { ok: true, detail: undefined, none: null, list: [1, undefined] },
  date: new Date(0),
  inside: { at: new Date(0), ratio: Number.NaN },
  number: 42,
  bigint: 1n,
  nan: Number.NaN,
  text: 'done',
  jsonText: '42',
  nothing: undefined,
  function: () => 1,
  bigintInside: { total: 1n },
  cycle,
};

const listed = Object.keys(RESULTS).map((name) => ({ name, description: name }));

const valueContext = {
  getTools: async () => listed,
  invokeTool: async (name: string) => RESULTS[name],
};

const textContext = {
  getTools: async () => listed,
  executeTool: async (tool: { readonly name: string }) => {
    const value = RESULTS[tool.name];
    if (typeof value !== 'object' || value === null) return typeof value === 'function' ? 'undefined' : String(value);
    try {
      return JSON.stringify(value);
    } catch {
      throw new Error('Tool execution failed.');
    }
  },
};

function webmcpOver(modelContext: object): WebMcp {
  vi.stubGlobal('document', { modelContext });
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('isSecureContext', true);
  return webMcpOf(testStep([], { action: 1_000 }), {
    run: (call, _label, work) => work({
      list: async (label) => webMcpAnswer(await askModelContext(null), label),
      call: async (label, pageCall) => webMcpAnswer(await askModelContext(pageCall), label),
    }, call),
    translate: translateCdpError,
    isNavigationRace: () => false,
  });
}

describe.each([
  { browser: 'a browser that answers with the value', modelContext: valueContext },
  { browser: 'a browser that answers with text', modelContext: textContext },
])('screen.webMcp.callTool on $browser', ({ modelContext }) => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the result from its text', async () => {
    const webMcp = webmcpOver(modelContext);
    const results: Record<string, unknown> = {};
    for (const tool of ['object', 'date', 'inside', 'number', 'bigint', 'nan', 'text', 'jsonText', 'nothing', 'function']) results[tool] = await webMcp.callTool(tool);
    expect(results).toStrictEqual({
      object: { ok: true, none: null, list: [1, null] },
      date: '1970-01-01T00:00:00.000Z',
      inside: { at: '1970-01-01T00:00:00.000Z', ratio: null },
      number: 42,
      bigint: 1,
      nan: 'NaN',
      text: 'done',
      jsonText: 42,
      nothing: null,
      function: null,
    });
  });

  it('fails a call whose result JSON cannot hold', async () => {
    const webMcp = webmcpOver(modelContext);
    for (const tool of ['bigintInside', 'cycle']) {
      await expect(webMcp.callTool(tool)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });
});
