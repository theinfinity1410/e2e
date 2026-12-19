/**
 * `agent.act({ onAction })` end to end: the hook runs after each action on
 * the settled screen, for model-chosen and replayed actions alike; a throw
 * from it fails the step without touching the step's recording. Steps with
 * verified outcomes can replay without a later assertion.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { readFileSync } from 'node:fs';
import { readEntries, replaceRecording } from '../helpers/trace-cache.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

const TITLE = 'screenshots every action';

const SUITE = `import { test, expect } from 'e2e';

test(${JSON.stringify(TITLE)}, async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async (event) => {
      const { index, action, source, summary } = event;
      for (const field of ['point', 'from', 'to']) expect(event).not.toHaveProperty(field);
      await screen.screenshot(\`\${index} \${source} \${action}: \${summary}\`);
    },
  });
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

const IN_HOOK_CHECK_SUITE = `import { test, expect } from 'e2e';

test('checks only inside the hook', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async ({ index }) => {
      await expect(screen.getByRole('status')).toHaveText(String(index));
    },
  });
});
`;

const THROW_AFTER_HAND_OFF_SUITE = `import { test, expect } from 'e2e';

test('throws after a hand-off', async ({ app, agent, screen }) => {
  await app.open();
  let replayed = false;
  await agent.act('increment the counter twice', {
    onAction: ({ source }) => {
      if (source === 'replay') replayed = true;
      else if (replayed) throw new Error('hook broke after the hand-off');
    },
  });
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

const DELAYED_SUITE = `import { test } from 'e2e';

test('the hook sees a change that lands after the tap', async ({ agent, screen }) => {
  await screen.navigate('/delayed');
  await agent.act('continue to the second view', {
    onAction: async () => {
      const arrived = await screen.getByRole('heading', { name: 'Second view' }).isVisible();
      await screen.screenshot(arrived ? 'arrived' : 'not yet');
    },
  });
});
`;

const TOOL_SUITE = `import { test } from 'e2e';

test('a mutating tool reaches the hook', async ({ app, screen, agent }) => {
  await app.open();
  await agent.act('seed the data', {
    onAction: ({ index, action, summary }) => screen.screenshot(\`\${index} \${action}: \${summary}\`),
  });
});
`;

const THROWING_SUITE = `import { test } from 'e2e';

test('a throwing hook fails the step', async ({ app, agent }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: () => {
      throw new Error('hook broke');
    },
  });
});
`;

interface ExecutorRecord {
  calls: number;
}

function twoTapExecutor(record: ExecutorRecord = { calls: 0 }): StepExecutor {
  return {
    name: 'two-tap-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      for (let tap = context.replayedPrefix?.replayedActions.length ?? 0; tap < 2; tap += 1) {
        const observation = await context.observe();
        await context.actions.tap({ id: nodeIdFor(observation.text, /button "Increment"/) });
      }
      return { status: 'passed' as const, summary: 'tapped Increment twice', verify: [{ role: 'status', name: 'Counter', check: 'exact', expected: '2' }] };
    },
  };
}

const continueExecutor: StepExecutor = {
  name: 'continue-executor',
  async runStep(context: StepExecutorContext) {
    const observation = await context.observe();
    await context.actions.tap({ id: nodeIdFor(observation.text, /button "Continue"/) });
    return { status: 'passed' as const, summary: 'tapped Continue' };
  },
};

const toolExecutor: StepExecutor = {
  name: 'tool-executor',
  async runStep(context: StepExecutorContext) {
    await context.budgets.runTool({ name: 'seed', mutates: true }, async () => undefined);
    return { status: 'passed' as const, summary: 'seeded' };
  },
};

function screenshotLabels(outcome: RunOutcome, title: string): string[] {
  const attempt = resultByTitle(outcome, title).attempts.at(-1)!;
  return attempt.steps.filter((step) => step.api === 'screen.screenshot').map((step) => step.label);
}

/**
 * Runs one suite twice against the read-write cache with the two-tap
 * executor, recording and then replaying; `between` edits the recording
 * before the replay.
 */
async function recordThenReplay(app: FixtureApp, suite: string, between?: (project: FixtureProject) => Promise<void>): Promise<{
  project: FixtureProject;
  recorded: RunOutcome;
  replayed: RunOutcome;
  second: ExecutorRecord;
}> {
  const project = createProject({ 'tests/act.e2e.ts': suite });
  const options = (record: ExecutorRecord) => ({
    appUrl: app.url,
    config: {
      tests: 'tests/**/*.e2e.ts',
      agents: { default: { executor: twoTapExecutor(record) } },
      cache: 'read-write' as const,
    },
  });
  const recorded = await runExisting(project, options({ calls: 0 }));
  await between?.(project);
  const second: ExecutorRecord = { calls: 0 };
  const replayed = await runExisting(project, options(second));
  return { project, recorded, replayed, second };
}

describe('agent.act onAction', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('runs after each model action, then for each replayed one, marked as the replay', async () => {
    const { project, recorded, replayed, second } = await recordThenReplay(app, SUITE);
    try {
      expect(resultByTitle(recorded, TITLE).status).toBe('passed');
      expect(screenshotLabels(recorded, TITLE)).toEqual([
        expect.stringMatching(/^1 model tap: /),
        expect.stringMatching(/^2 model tap: /),
      ]);
      const attempt = resultByTitle(recorded, TITLE).attempts.at(-1)!;
      for (const step of attempt.steps.filter((candidate) => candidate.api === 'screen.screenshot')) {
        expect(step.artifacts).toHaveLength(1);
      }
      expect(resultByTitle(replayed, TITLE).status).toBe('passed');
      expect(second.calls).toBe(0);
      expect(screenshotLabels(replayed, TITLE)).toEqual([
        expect.stringMatching(/^1 replay tap: /),
        expect.stringMatching(/^2 replay tap: /),
      ]);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('exposes dispatched viewport points and isolates hook mutations from replay', async () => {
    let calls = 0;
    const executor: StepExecutor = {
      name: 'point-executor',
      async runStep(context) {
        calls += 1;
        await context.observe();
        await context.actions.hoverAt({ x: -10, y: -20 });
        await context.actions.tapAt({ x: 300.4, y: 60.4 });
        await context.actions.dragAt({ x: 300.4, y: 60.4 }, { x: 200.4, y: 100.4 });
        await context.actions.swipeAt({ x: 200.4, y: 100.4 }, { x: 120.4, y: 140.4 });
        return { status: 'passed', summary: 'hovered, tapped, dragged, and swiped the pin', verify: [{ role: 'status', name: 'Hit', check: 'exact', expected: 'moved red to 120,140' }] };
      },
    };
    const project = createProject({ 'tests/points.e2e.ts': `import { test, expect } from 'e2e';

test('captures point geometry', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  const events = [];
  await agent.act('hover, tap the red pin, and drag it to the middle', {
    onAction: (event) => {
      events.push(structuredClone(event));
      for (const point of [event.point, event.from, event.to]) {
        if (point) Object.assign(point, { x: 50, y: 50 });
      }
    },
  });
  expect(events.map(({ action, point, from, to }) => ({ action, point, from, to }))).toEqual([
    { action: 'hoverAt', point: { x: 0, y: 0 }, from: undefined, to: undefined },
    { action: 'tapAt', point: { x: 300, y: 60 }, from: undefined, to: undefined },
    { action: 'dragAt', point: undefined, from: { x: 300, y: 60 }, to: { x: 200, y: 100 } },
    { action: 'swipeAt', point: undefined, from: { x: 200, y: 100 }, to: { x: 120, y: 140 } },
  ]);
  await expect(screen.getByRole('status')).toHaveText('moved red to 120,140');
});
` });
    const options = {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        agents: { default: { executor } },
        cache: 'read-write' as const,
      },
    };
    try {
      const recorded = await withAcceleratedClock(() => runExisting(project, options));
      expect(resultByTitle(recorded, 'captures point geometry').attempts.at(-1)?.error).toBeUndefined();
      expect(resultByTitle(recorded, 'captures point geometry').status).toBe('passed');
      expect((await readEntries(project))[0]?.entry.payload.actions).toMatchObject([
        { name: 'hoverAt', point: { x: 0, y: 0 } },
        { name: 'tapAt', point: { x: 300, y: 60 } },
        { name: 'dragAt', from: { point: { x: 300, y: 60 } }, to: { point: { x: 200, y: 100 } } },
        { name: 'swipeAt', from: { point: { x: 200, y: 100 } }, to: { point: { x: 120, y: 140 } } },
      ]);
      const replayed = await withAcceleratedClock(() => runExisting(project, options));
      expect(resultByTitle(replayed, 'captures point geometry').attempts.at(-1)?.error).toBeUndefined();
      expect(resultByTitle(replayed, 'captures point geometry').status).toBe('passed');
      expect(calls).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('replays a verified step when the only assertions run inside the hook', async () => {
    const { project, recorded, replayed, second } = await recordThenReplay(app, IN_HOOK_CHECK_SUITE);
    try {
      expect(resultByTitle(recorded, 'checks only inside the hook').status).toBe('passed');
      expect(resultByTitle(replayed, 'checks only inside the hook').status).toBe('passed');
      expect(await readEntries(project)).toHaveLength(1);
      expect(second.calls).toBe(0);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('fails the replay when the final hook rejects a visible success, without trying the action again', async () => {
    const suite = `import { test, expect } from 'e2e';
test('checks the committed count', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async ({ index, source }) => {
      if (index !== 2) return;
      await expect(screen.getByRole('status')).toHaveText('2');
      if (source === 'replay') throw new Error('Server committed three increments');
    },
  });
});`;
    const { project, recorded, replayed, second } = await recordThenReplay(app, suite);
    try {
      expect(recorded.exitCode).toBe(0);
      const result = resultByTitle(replayed, 'checks the committed count');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]?.error?.message).toContain('Server committed three increments');
      expect(second.calls).toBe(0);
    } finally {
      project.cleanup();
    }
  });

  it('keeps the recording when it throws after a replay handed the step over', async () => {
    let recording = '';
    // The second recorded tap no longer finds its button: the replay taps
    // once and hands the step to the executor, whose tap the hook rejects.
    const { project, replayed } = await withAcceleratedClock(() => recordThenReplay(app, THROW_AFTER_HAND_OFF_SUITE, async (recorded) => {
      const entries = await readEntries(recorded);
      expect(entries).toHaveLength(1);
      const { file, entry } = entries[0]!;
      const [first, second] = entry.payload.actions;
      if (first === undefined || second?.name !== 'tap') throw new Error(`expected two taps, got ${JSON.stringify(entry.payload.actions)}`);
      await replaceRecording(entries[0]!, { ...entry.payload, actions: [first, { ...second, target: { ...second.target, name: 'No Such Button' } }] });
      recording = readFileSync(file, 'utf8');
    }));
    try {
      const attempt = resultByTitle(replayed, 'throws after a hand-off').attempts.at(-1)!;
      expect(attempt.error?.message).toContain('agent.act onAction failed: hook broke after the hand-off');
      expect((await readEntries(project)).map(({ file }) => readFileSync(file, 'utf8'))).toEqual([recording]);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('waits for the screen the action left before calling the hook', async () => {
    const { outcome, project } = await runProject(
      { 'tests/delayed.e2e.ts': DELAYED_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: continueExecutor } } } },
    );
    try {
      expect(screenshotLabels(outcome, 'the hook sees a change that lands after the tap')).toEqual(['arrived']);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('runs after a mutating project tool', async () => {
    const { outcome, project } = await runProject(
      { 'tests/tool.e2e.ts': TOOL_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: toolExecutor } } } },
    );
    try {
      expect(screenshotLabels(outcome, 'a mutating tool reaches the hook')).toEqual(['1 tool:seed: ran seed']);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('fails the step with the hook error after the first action', async () => {
    const { outcome, project } = await runProject(
      { 'tests/throwing.e2e.ts': THROWING_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: twoTapExecutor() } } } },
    );
    try {
      const attempt = resultByTitle(outcome, 'a throwing hook fails the step').attempts.at(-1)!;
      expect(attempt.error?.code).toBe('ACTION_FAILED');
      expect(attempt.error?.message).toContain('agent.act onAction failed: hook broke');
      const step = attempt.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.status).toBe('failed');
      expect(step.metrics?.actionSteps).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 120_000);
});
