import { describe, expect, it, onTestFinished } from 'vitest';
import { launch, prepare } from '@e2e-dev/core';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { scripted, shop } from '../helpers/core-shop.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { counterTarget, createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';

function counter() {
  const calls = { count: 0 };
  const executor: StepExecutor = {
    name: 'increment',
    version: 'test',
    async runStep(context) {
      calls.count += 1;
      const observation = await context.observe();
      await context.actions.tap({ id: nodeIdFor(observation.text, /button "Increment"/) });
      return { status: 'passed', summary: 'incremented', verify: [{ role: 'status', name: 'Counter', check: 'exact', expected: '1' }] };
    },
  };
  return { config: { targets: [counterTarget('fake')], agents: { default: { executor } }, cache: 'read-write' as const }, calls };
}

it.each(['same client', 'other client', 'nested hook'])('saves both verified acts when steps overlap (%s)', async (where) => {
  const project = createProject({ 'tests/overlap.e2e.ts': `import { test, expect } from 'e2e';
    test('overlap', async ({ app, agent, screen, launch }) => {
      await app.open();
      const reviewer = await launch({ name: 'reviewer' });
      await reviewer.screen.navigate('/');
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const nested = ${where === 'nested hook'};
      const check = () => expect(${where === 'other client' ? 'screen' : 'reviewer.screen'}.getByRole('status', 'Counter'))
        .toHaveText('${where === 'other client' ? '1' : '0'}');
      const pending = reviewer.agent.act('increment', {
        onBeforeAction: async () => {
          entered.resolve();
          await release.promise;
          if (nested) await check();
        },
      });
      await entered.promise;
      await agent.act('increment');
      if (!nested) await check();
      release.resolve();
      await pending;
    });` });
  const { config, calls } = counter();
  try {
    for (const replay of [false, true]) {
      const attempt = resultByTitle(await runExisting(project, { config }), 'overlap').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const acts = attempt.steps.filter((step) => step.api === 'agent.act');
      expect(acts.map((step) => [step.actor, step.cache?.mode, step.cache?.write])).toEqual([
        ['reviewer', replay ? 'self-finalized' : 'missed', replay ? 'kept' : 'saved'],
        [undefined, replay ? 'self-finalized' : 'missed', replay ? 'kept' : 'saved'],
      ]);
      expect(await readEntries(project)).toHaveLength(2);
    }
    expect(calls.count).toBe(2);
  } finally { project.cleanup(); }
});

it('keeps a verified replay when the only assertion runs inside the acting client\'s hook', async () => {
  const project = createProject({ 'tests/hook.e2e.ts': `import { test, expect } from 'e2e';
    test('hook', async ({ app, screen, launch }) => {
      await app.open();
      const reviewer = await launch({ name: 'reviewer' });
      await reviewer.screen.navigate('/');
      let replayed;
      await reviewer.agent.act('increment', {
        onBeforeAction: async ({ source }) => {
          replayed = source === 'replay';
          await expect(screen.getByRole('status', 'Counter')).toHaveText('0');
        },
      });
      if (!replayed) await expect(reviewer.screen.getByRole('status', 'Counter')).toHaveText('1');
    });` });
  const { config, calls } = counter();
  try {
    for (const replay of [false, true]) {
      const attempt = resultByTitle(await runExisting(project, { config }), 'hook').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(attempt.steps.find((step) => step.api === 'agent.act')?.cache?.write).toBe(replay ? 'kept' : 'saved');
      expect(await readEntries(project)).toHaveLength(1);
    }
    expect(calls.count).toBe(1);
  } finally { project.cleanup(); }
});

/** Shared project and cache across independent launches of the same checkout. */
function checkoutSessions(executor: StepExecutor, preceding?: string) {
  const project = createProject({ 'package.json': '{}' });
  let priming = false;
  const withHistory: StepExecutor = {
    ...executor,
    runStep: async (ctx) => priming ? { status: 'passed', summary: 'ready' } : executor.runStep(ctx),
  };
  const runtime = prepare(createFakeEngine({ scene: shop }).engine, {
    cwd: project.dir, agents: { default: { executor: withHistory } }, cache: 'read-write',
  });
  onTestFinished(async () => {
    await runtime.dispose();
    project.cleanup();
  });
  const open = async () => {
    const session = await launch(runtime, { name: 'checkout' });
    await session.screen.navigate('/');
    return session;
  };
  // Seed and probe under the same preceding instruction as the overlapping checkout.
  const baseline = async () => {
    const session = await open();
    if (preceding) {
      priming = true;
      await session.agent.act(preceding);
      priming = false;
    }
    return session;
  };
  const seed = async () => {
    await using session = await baseline();
    await session.agent.act('checkout');
    await session.screen.getByRole('status', 'Paid').waitFor();
  };
  return { project, open, baseline, seed };
}

it.each([
  { seeded: false, failsFirst: true },
  { seeded: true, failsFirst: true },
  { seeded: false, failsFirst: false },
  { seeded: true, failsFirst: false },
])('a caught launch failure drops only finished, unchecked acts (seeded=$seeded, fails first=$failsFirst)', async ({ seeded, failsFirst }) => {
  const entered = gate();
  const release = gate();
  const brain = scripted();
  const executor: StepExecutor = {
    ...brain,
    async runStep(context) {
      if (context.step.instruction !== 'find sale') return brain.runStep(context);
      if (!failsFirst) {
        entered.open();
        await release.promise;
      }
      return { status: 'failed', summary: 'missing sale' };
    },
  };
  const { project, open, baseline, seed } = checkoutSessions(executor, failsFirst ? undefined : 'find sale');
  if (seeded) await seed();
  {
    await using session = await open();
    const fail = () => expect(session.agent.act('find sale')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    const checkout = () => session.agent.act('checkout', {
      onBeforeAction: async () => {
        if (!failsFirst) return;
        entered.open();
        await release.promise;
      },
    });
    const pending = failsFirst ? checkout() : fail();
    await entered.promise;
    if (failsFirst) {
      await session.screen.getByRole('button', 'Add to cart').waitFor();
      await fail();
    } else {
      await checkout();
    }
    release.open();
    await pending;
    await session.screen.getByRole('status', 'Paid').waitFor();
  }
  expect(brain.calls).toBe(1);
  const retained = (await readEntries(project)).length;
  await using next = await baseline();
  const result = await next.agent.act('checkout');
  expect([retained, result.cache?.mode]).toEqual(failsFirst ? [1, 'self-finalized'] : [0, 'missed']);
});

describe.each(['serial', 'overlapping'])('%s failures after a checkout replay', (order) => {
  it.each([
    { first: 'offline', second: 'sale', checkBetween: false, kept: false },
    { first: 'sale', second: 'offline', checkBetween: false, kept: false },
    { first: 'offline', second: 'sale', checkBetween: true, kept: true },
    { first: 'sale', second: 'offline', checkBetween: true, kept: false },
    { first: 'offline', second: undefined, checkBetween: false, kept: true },
  ])('settles $first then $second (check between=$checkBetween)', async ({ first, second, checkBetween, kept }) => {
    const entered = gate();
    const release = gate();
    const brain = scripted();
    const { project, open, baseline, seed } = checkoutSessions({
      ...brain,
      async runStep(context) {
        const instruction = context.step.instruction;
        if (instruction === 'checkout') return brain.runStep(context);
        if (order === 'overlapping' && instruction === first) {
          entered.open();
          await release.promise;
        }
        if (instruction === 'offline') throw new AgentError('MODEL_PROVIDER_FAILED', 'offline');
        return { status: 'failed', summary: 'missing sale' };
      },
    }, order === 'overlapping' ? first : undefined);
    await seed();
    {
      await using session = await open();
      const fail = (instruction: string) => expect(session.agent.act(instruction)).rejects.toMatchObject({
        code: instruction === 'offline' ? 'MODEL_PROVIDER_FAILED' : 'ACTION_FAILED',
      });
      const pending = order === 'overlapping' ? fail(first) : undefined;
      if (pending) await entered.promise;
      expect((await session.agent.act('checkout')).cache?.mode).toBe('self-finalized');
      release.open();
      await (pending ?? fail(first));
      if (checkBetween) await session.screen.getByRole('status', 'Paid').waitFor();
      if (second) await fail(second);
    }
    const retained = (await readEntries(project)).length;
    await using next = await baseline();
    const result = await next.agent.act('checkout');
    expect([retained, result.cache?.mode, brain.calls]).toEqual(kept ? [1, 'self-finalized', 1] : [0, 'missed', 2]);
  });
});
