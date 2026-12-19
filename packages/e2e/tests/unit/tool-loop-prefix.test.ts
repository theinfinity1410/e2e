import { createAnthropic } from '@ai-sdk/anthropic';
import { tool } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBuiltInAgent } from '@e2e-dev/core/lib/agent/default-agent';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { defineEngine, type Engine } from '@e2e-dev/core/lib/engine/index';
import type { ModelInstance } from '@e2e-dev/core/lib/types';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

function changingScreen(rows: number, variant: () => number): Engine {
  return defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({ observe: async () =>
      snapshot(
        Array.from({ length: rows }, (_, i) => ({
          ref: { id: `n${String(i)}`, revision: '' },
          role: i === 0 ? 'button' : 'text',
          name: `v${String(variant())} row ${String(i)} ${rows > 100 ? 'x'.repeat(90) : ''}`,
        })),
      ) }),
  });
}

interface Block {
  readonly type: string;
  readonly text?: string;
  readonly signature?: string;
}

interface Body {
  readonly system?: unknown;
  readonly tools?: readonly { readonly name: string }[];
  readonly tool_choice?: { readonly type: string };
  readonly messages: readonly { readonly role: string; readonly content: string | readonly Block[] }[];
}

type Reply = (accepted: number) => { readonly name: string; readonly input: Record<string, unknown> };

const observe = { name: 'observe', input: {} };
const conclude = { name: 'complete_step', input: { status: 'passed', summary: 'done' } };

function capturingModel(reply: Reply): { model: ModelInstance; requests: Body[] } {
  const requests: Body[] = [];
  const fetchFake: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Body;
    requests.push(body);
    const n = requests.length;
    const call = reply(n);
    return new Response(
      JSON.stringify({
        id: `msg_${String(n)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [
          { type: 'thinking', thinking: '', signature: `sig-${String(n)}` },
          { type: 'tool_use', id: `toolu_${String(n)}`, name: call.name, input: call.input },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const model = createAnthropic({ apiKey: 'test-key', fetch: fetchFake })('claude-opus-5-5') as unknown as ModelInstance;
  return { model, requests };
}

function downgradingForcedToolChoice(base: ModelInstance): ModelInstance {
  type Options = { readonly toolChoice?: { readonly type: string } };
  type Result = { readonly warnings?: readonly unknown[] };
  const target = base as unknown as { doGenerate: (options: Options) => Promise<Result> };
  return new Proxy(base, {
    get(object, property) {
      if (property !== 'doGenerate') {
        const value = Reflect.get(object, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
      }
      return async (options: Options): Promise<Result> => {
        const forced = options.toolChoice !== undefined && options.toolChoice.type !== 'auto' && options.toolChoice.type !== 'none';
        const result = await target.doGenerate.call(object, forced ? { ...options, toolChoice: { type: 'auto' } } : options);
        if (!forced) return result;
        return { ...result, warnings: [...(result.warnings ?? []), { type: 'unsupported', feature: 'toolChoice', details: 'using auto' }] };
      };
    },
  }) as ModelInstance;
}

function firstUserText(body: Body): string {
  const content = body.messages[0]!.content;
  return typeof content === 'string' ? content : content.map((block) => block.text ?? '').join('');
}

function replayedThinking(body: Body): string[] {
  return body.messages.flatMap((message, i) =>
    typeof message.content === 'string'
      ? []
      : message.content.flatMap((block, j) => (block.type === 'thinking' ? [`messages.${String(i)}.content.${String(j)}=${block.signature ?? ''}`] : [])),
  );
}

describe('the request prefix of an agent step on Anthropic', () => {
  beforeAll(() => {
    (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  });
  afterAll(() => {
    delete (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS;
  });

  it('keeps the system prompt identical on every turn, the switch to auto included', async () => {
    let variant = 1;
    const { model, requests } = capturingModel((n) => {
      variant = n + 1;
      return n <= 3 ? observe : conclude;
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => variant), {
      config: { agents: { default: { model: downgradingForcedToolChoice(model) } } },
    });

    await fixtures.agent.act('look around, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(4);
    expect(requests.map((body) => body.tool_choice?.type)).toEqual(['auto', 'auto', 'auto', 'auto']);
    const [first] = requests as [Body];
    expect(JSON.stringify(first.system)).toContain('Reply with tool calls only');
    expect(requests.map((body) => JSON.stringify(body.system))).toEqual(Array<string>(4).fill(JSON.stringify(first.system)));
    expect(requests.map((body) => body.tools!.map((entry) => entry.name).join(','))).toEqual(Array<string>(4).fill('observe,screenshot,complete_step'));
    expect(replayedThinking(requests[3]!)).toEqual(['messages.1.content.0=sig-1', 'messages.3.content.0=sig-2', 'messages.5.content.0=sig-3']);
  });

  it('drops signed thinking when a rejected replay check leaves only observation tools', async () => {
    const { context } = fakeExecutorContext({ verbs: ['tap'] });
    const { model, requests } = capturingModel((n) => n === 1
      ? { name: 'complete_step', input: { ...conclude.input, verify: [{ node: 'n1', check: 'exact' }] } }
      : conclude);
    let correcting = false;
    await createBuiltInAgent().runStep({
      ...context,
      model,
      observe: async () => ({ revision: '1', text: '#n1 button "Pay"', truncated: false, viewport: { width: 800, height: 600 } }),
      recordChecks: () => {
        correcting = true;
        return 'Payment not observed';
      },
      get verifyOnly() { return correcting; },
    });
    expect(requests[0]!.tools?.some((entry) => entry.name === 'tap')).toBe(true);
    expect(requests[1]!.tools?.some((entry) => entry.name === 'tap')).toBe(false);
    expect(replayedThinking(requests[1]!)).toEqual([]);
  });

  it('leaves out earlier thinking when the model-call budget forces a conclusion', async () => {
    const { model, requests } = capturingModel((n) => (n <= 2 ? observe : conclude));
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('look around twice, then conclude', { maxModelCalls: 4 });

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(3);
    expect(requests[1]!.tools!.map((entry) => entry.name)).toEqual(['observe', 'screenshot', 'complete_step']);
    expect(replayedThinking(requests[1]!)).toEqual(['messages.1.content.0=sig-1']);
    expect(requests[2]!.tools!.map((entry) => entry.name)).toEqual(['complete_step']);
    expect(replayedThinking(requests[2]!)).toEqual([]);
    expect(steps.all()[0]!.turns!.some((turn) => turn.outcome.includes('only complete_step is offered, so the earlier reasoning is not sent again'))).toBe(true);
  });

  it('keeps the forced reply thinking on a repaired conclusion', async () => {
    const { model, requests } = capturingModel((n) => {
      if (n <= 2) return observe;
      if (n === 3) return { name: 'complete_step', input: { status: 'blocked', summary: 'could not tell' } };
      return conclude;
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('look around twice, then conclude', { maxModelCalls: 4 });

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tools!.map((entry) => entry.name)).toEqual(['complete_step']);
    expect(replayedThinking(requests[3]!)).toEqual(['messages.5.content.0=sig-3']);
  });

  it('stops replaying the thinking from a message an elision rewrote, and keeps the thinking produced after it', async () => {
    let variant = 1;
    const { model, requests } = capturingModel((n) => {
      if (n === 1) variant = 2;
      return n <= 2 ? observe : conclude;
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(600, () => variant), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('look around twice, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(3);
    const [first, second, third] = requests as [Body, Body, Body];
    expect(firstUserText(first)).toContain('Current screen (revision');
    expect(firstUserText(second)).toContain('[earlier screen elided');
    expect(replayedThinking(second)).toEqual([]);
    expect(firstUserText(third)).toBe(firstUserText(second));
    expect(replayedThinking(third)).toEqual(['messages.3.content.0=sig-2']);
    expect(steps.all()[0]!.turns!.some((turn) => turn.outcome.includes('message 1 was rewritten, so the reasoning after it is not sent again'))).toBe(true);
  });

  it('notices a message a custom executor edits in place, not only one it replaces', async () => {
    const look = { name: 'look', input: {} };
    const { model, requests } = capturingModel((n) => (n <= 2 ? look : conclude));
    const executor = createToolLoopExecutor({
      name: 'editing',
      tools: () => ({ look: tool({ description: 'Looks.', inputSchema: z.object({}), execute: async () => 'looked' }) }),
      buildPrompt: () => 'Execute this test step: look twice, then conclude.',
      prepareMessages: (messages, { stepNumber }) => {
        const opening = messages[0];
        if (stepNumber === 2 && opening?.role === 'user') opening.content = 'Execute this test step: look twice, then conclude. [edited in place]';
        return messages;
      },
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { executor, model } } } });

    await fixtures.agent.act('look twice, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(3);
    expect(replayedThinking(requests[1]!)).toEqual(['messages.1.content.0=sig-1']);
    expect(firstUserText(requests[2]!)).toContain('[edited in place]');
    expect(replayedThinking(requests[2]!)).toEqual([]);
  });

  it('notices a tool result a custom executor edits in place, below the part', async () => {
    const look = { name: 'look', input: {} };
    const { model, requests } = capturingModel((n) => (n <= 2 ? look : conclude));
    const executor = createToolLoopExecutor({
      name: 'editing',
      tools: () => ({ look: tool({ description: 'Looks.', inputSchema: z.object({}), execute: async () => 'looked' }) }),
      buildPrompt: () => 'Execute this test step: look twice, then conclude.',
      prepareMessages: (messages, { stepNumber }) => {
        const result = messages[2];
        if (stepNumber === 2 && result?.role === 'tool' && result.content[0]?.type === 'tool-result') {
          result.content[0].output = { type: 'text', value: 'looked [edited in place]' };
        }
        return messages;
      },
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { executor, model } } } });

    await fixtures.agent.act('look twice, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2]!.messages[2])).toContain('looked [edited in place]');
    expect(replayedThinking(requests[2]!)).toEqual(['messages.1.content.0=sig-1']);
  });

  it('keeps every reasoning part when a custom executor clones the history each turn', async () => {
    const look = { name: 'look', input: {} };
    const { model, requests } = capturingModel((n) => (n <= 2 ? look : conclude));
    const executor = createToolLoopExecutor({
      name: 'cloning',
      tools: () => ({ look: tool({ description: 'Looks.', inputSchema: z.object({}), execute: async () => 'looked' }) }),
      buildPrompt: () => [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Execute this test step: look twice, then conclude.' },
            { type: 'file', data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' },
          ],
        },
      ],
      prepareMessages: (messages) => structuredClone(messages),
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { executor, model } } } });

    await fixtures.agent.act('look twice, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(requests).toHaveLength(3);
    expect(replayedThinking(requests[2]!)).toEqual(['messages.1.content.0=sig-1', 'messages.3.content.0=sig-2']);
    expect(steps.all()[0]!.turns!.some((turn) => turn.outcome.includes('was rewritten'))).toBe(false);
  });
});

describe('the request prefix of an agent step on other providers', () => {
  it('replays every reasoning part after an elision: nothing binds them to the prefix', async () => {
    let variant = 1;
    const model = installFakeLoopModel(({ turn }) => {
      variant = turn + 1;
      return {
        reasoning: `thought ${String(turn)}`,
        toolCalls: turn <= 2 ? [{ toolName: 'observe', input: {} }] : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }],
      };
    });
    const { fixtures, steps } = await attemptFixtures(changingScreen(600, () => variant), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('look around twice, then conclude');

    expect(steps.all()[0]!.status).toBe('passed');
    expect(loopCalls).toHaveLength(3);
    expect(loopCalls[1]!.prompt).toContain('[earlier screen elided');
    expect(loopCalls.map((call) => call.reasoningParts)).toEqual([0, 1, 2]);
  });

  it('replays reasoning when the model-call budget forces a conclusion', async () => {
    const model = installFakeLoopModel(({ turn }) => ({
      reasoning: `thought ${String(turn)}`,
      toolCalls: turn <= 2 ? [{ toolName: 'observe', input: {} }] : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }],
    }));
    const { fixtures, steps } = await attemptFixtures(changingScreen(20, () => 1), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('look around twice, then conclude', { maxModelCalls: 4 });

    expect(steps.all()[0]!.status).toBe('passed');
    expect(loopCalls).toHaveLength(3);
    expect(loopCalls[1]!.toolNames).toEqual(['complete_step', 'observe', 'screenshot']);
    expect(loopCalls[2]!.toolNames).toEqual(['complete_step']);
    expect(loopCalls.map((call) => call.reasoningParts)).toEqual([0, 1, 2]);
  });
});
