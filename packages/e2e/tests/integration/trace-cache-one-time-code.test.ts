import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

const CODE_SUITE = `import { test, expect } from 'e2e';

test('confirms with the code', async ({ agent, screen }) => {
  await screen.navigate('/one-time-code');
  await agent.act('type the code shown on the page into the code boxes');
  await expect(screen.getByRole('status')).toHaveText('Code verified');
});
`;

interface CodeRecord {
  calls: number;
  sawIncorrect: boolean;
}

function focusedCodeExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'focused-code-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      for (const [index, digit] of [...code].entries()) {
        await context.actions.tap({ id: nodeIdFor(observation.text, new RegExp(`textbox "Digit ${String(index + 1)}"`)) });
        await context.actions.typeText(digit, { replace: false });
      }
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code', verify: [{ role: 'status', check: 'exact', expected: 'Code verified' }] };
    },
  };
}

function halvesExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'halves-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 1"/) }, code.slice(0, 3));
      await context.actions.pressKey('Tab');
      await context.actions.typeText(code.slice(3), { replace: false });
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code', verify: [{ role: 'status', check: 'exact', expected: 'Code verified' }] };
    },
  };
}

function enterBetweenExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'enter-between-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const observation = await context.observe();
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 1"/) }, code.slice(0, 3));
      await context.actions.pressKey('Enter');
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 2"/) }, code.slice(3));
      return { status: 'passed' as const, summary: 'typed the code', verify: [{ role: 'status', check: 'exact', expected: 'Code verified' }] };
    },
  };
}

/** Reads the code off the page and types it one digit per box, as a model does. No model. */
function codeExecutor(record: CodeRecord, method: 'type' | 'press' | 'pressKey' = 'type'): StepExecutor {
  return {
    name: 'code-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      for (const [index, digit] of [...code].entries()) {
        const target = { id: nodeIdFor(observation.text, new RegExp(`textbox "Digit ${String(index + 1)}"`)) };
        if (method === 'pressKey') {
          await context.actions.tap(target);
          await context.actions.pressKey(digit);
        } else await context.actions[method](target, digit);
      }
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code', verify: [{ role: 'status', check: 'exact', expected: 'Code verified' }] };
    },
  };
}

describe('trace cache: a one-time code typed one digit per box', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: CodeRecord[] = [];

  const options = () => {
    const record: CodeRecord = { calls: 0, sawIncorrect: false };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: codeExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/code.e2e.ts': CODE_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('records the first box as a gap and never types the last run\'s code', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const entries = await readEntries(project);
    expect(entries).toHaveLength(1);
    const { actions } = entries[0]!.entry.payload;
    expect(actions).toEqual([{ name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' }]);

    const second = await runExisting(project, options());
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    expect(records.at(-1)!.sawIncorrect).toBe(false);
    const step = resultByTitle(second, 'confirms with the code').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'missed', reason: 'gap', totalActions: 1 });
  }, 240_000);
});

const suiteOn = (pathname: string, instruction?: string): string => {
  const suite = CODE_SUITE.replace("'/one-time-code'", `'${pathname}'`);
  return instruction === undefined ? suite : suite.replace('type the code shown on the page into the code boxes', instruction);
};

describe('trace cache: a one-time code typed into each focused box', () => {
  let app: FixtureApp;
  let marked: FixtureProject;
  const records: CodeRecord[] = [];

  const options = () => {
    const record: CodeRecord = { calls: 0, sawIncorrect: false };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: focusedCodeExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    marked = createProject({ 'tests/code.e2e.ts': CODE_SUITE });
  }, 60_000);

  afterAll(async () => {
    marked?.cleanup();
    await app?.close();
  });

  it('records the first focused digit as a gap on a screen that listed a one-time-code field', async () => {
    const first = await runExisting(marked, options());
    expect(first.exitCode).toBe(0);
    const entries = await readEntries(marked);
    expect(entries).toHaveLength(1);
    const { actions } = entries[0]!.entry.payload;
    expect(actions.map((action) => action.name)).toEqual(['tap', 'tool']);
    expect(actions[1]).toEqual({ name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' });

    const second = await runExisting(marked, options());
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    expect(records.at(-1)!.sawIncorrect).toBe(false);
    const step = resultByTitle(second, 'confirms with the code').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;
    expect(step.cache).toMatchObject({ mode: 'agent-concluded', reason: 'gap', derived: 'minted-token', replayedActions: 1 });
  }, 240_000);

});

describe('trace cache: a code typed across boxes that declare no purpose', () => {
  let app: FixtureApp;
  const projects: FixtureProject[] = [];
  const records: CodeRecord[] = [];
  const gap = { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' };

  const options = (executor: (record: CodeRecord) => StepExecutor) => {
    const record: CodeRecord = { calls: 0, sawIncorrect: false };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: executor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  const projectFor = (suite: string): FixtureProject => {
    const project = createProject({ 'tests/code.e2e.ts': suite });
    projects.push(project);
    return project;
  };

  const actStep = (outcome: RunOutcome) =>
    resultByTitle(outcome, 'confirms with the code').attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!;

  beforeAll(async () => {
    app = await startFixtureApp();
  }, 60_000);

  afterAll(async () => {
    for (const project of projects) project.cleanup();
    await app?.close();
  });

  it.each([
    ['one digit per box', '/one-time-code-plain', codeExecutor],
    ['one press per box', '/one-time-code-plain', (record: CodeRecord) => codeExecutor(record, 'press')],
    ['three and three, with Tab and the focused box', '/one-time-code-plain?parts=2', halvesExecutor],
  ])('records %s as one gap from the first piece and never types the last run\'s code', async (_split, pathname, executor) => {
    const project = projectFor(suiteOn(pathname));
    const first = await runExisting(project, options(executor));
    expect(first.exitCode).toBe(0);
    // No piece is a word of "Your code is ...": the pieces typed in a row join into it.
    expect((await readEntries(project))[0]!.entry.payload.actions).toEqual([gap]);

    const second = await runExisting(project, options(executor));
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    expect(records.at(-1)!.sawIncorrect).toBe(false);
    expect(actStep(second).cache).toMatchObject({ mode: 'missed', reason: 'gap', derived: 'minted-token', totalActions: 1 });
  }, 240_000);

  it.each([
    ['typeText', focusedCodeExecutor],
    ['pressKey', (record: CodeRecord) => codeExecutor(record, 'pressKey')],
  ])('cuts focused digits sent with %s after the tap that focused the first box', async (_method, executor) => {
    const project = projectFor(suiteOn('/one-time-code-plain'));
    const first = await runExisting(project, options(executor));
    expect(first.exitCode).toBe(0);
    const { actions, verify } = (await readEntries(project))[0]!.entry.payload;
    expect(verify).toEqual([]);
    expect(actions).toEqual([expect.objectContaining({ name: 'tap' }), gap]);

    const second = await runExisting(project, options(executor));
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    expect(records.at(-1)!.sawIncorrect).toBe(false);
    expect(actStep(second).cache).toMatchObject({ mode: 'agent-concluded', reason: 'gap', derived: 'minted-token', replayedActions: 1 });
  }, 240_000);

  it('records the whole code as one gap when the page also shows one of its digits as a word', async () => {
    const project = projectFor(suiteOn('/one-time-code-plain?label=1&code=482613'));
    const first = await runExisting(project, options(codeExecutor));
    expect(first.exitCode).toBe(0);
    expect((await readEntries(project))[0]!.entry.payload.actions).toEqual([gap]);

    const second = await runExisting(project, options(codeExecutor));
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    expect(actStep(second).cache).toMatchObject({ mode: 'missed', reason: 'gap', derived: 'minted-token', totalActions: 1 });
  }, 240_000);

  it('keeps pieces replayable when an action other than a tap or Tab sits between them', async () => {
    const project = projectFor(suiteOn('/one-time-code-plain?parts=2&code=482913'));
    const first = await runExisting(project, options(enterBetweenExecutor));
    expect(first.exitCode).toBe(0);
    const { actions } = (await readEntries(project))[0]!.entry.payload;
    expect(actions.map((action) => ('value' in action ? `${action.name} ${action.value}` : action.name))).toEqual(['type 482', 'pressKey', 'type 913']);
  }, 240_000);

  it('replays a code the instruction spells out, piece by piece', async () => {
    const project = projectFor(suiteOn('/one-time-code-plain?code=482913', 'type the code 482913 into the code boxes'));
    const first = await runExisting(project, options(codeExecutor));
    expect(first.exitCode).toBe(0);
    const { actions } = (await readEntries(project))[0]!.entry.payload;
    expect(actions.map((action) => ('value' in action ? action.value : action.name))).toEqual(['4', '8', '2', '9', '1', '3']);

    const second = await runExisting(project, options(codeExecutor));
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(0);
    expect(actStep(second).cache).toMatchObject({ mode: 'self-finalized', replayedActions: 6, totalActions: 6 });
  }, 240_000);
});
