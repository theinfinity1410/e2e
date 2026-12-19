import { expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, runExisting } from '../helpers/run-project.ts';
import { onlyActStep, readEntries } from '../helpers/trace-cache.ts';

const TITLE = 'opens Library';
const SUITE = `import { test, expect } from 'e2e';
test('${TITLE}', async ({ agent, screen }) => {
  await screen.navigate('/route-announcer');
  await agent.act('Open Library');
  await expect(screen.getByTestId('notes')).toHaveText('Meeting notes');
});`;

it.each([
  ['announced', 'silent', true],
  ['silent', 'announced', true],
  ['announced', 'app-alert', false],
] as const)('records %s, replays %s, passes=%s', async (recordVariant, replayVariant, passes) => {
  const app = await startFixtureApp();
  const project = createProject({ 'tests/library.e2e.ts': SUITE });
  let calls = 0;
  const executor: StepExecutor = {
    name: 'library',
    version: 'test',
    async runStep(context) {
      calls += 1;
      const observation = await context.observe();
      await context.actions.tap({ id: nodeIdFor(observation.text, /link "Library"/) });
      await context.observe();
      return { status: 'passed', summary: 'Library opened', verify: [
        { testId: 'notes', check: 'exact', expected: 'Meeting notes' },
        { testId: 'draft', check: 'hidden' },
      ] };
    },
  };
  const config = { tests: 'tests/**/*.e2e.ts', agents: { default: { executor } }, cache: 'read-write' as const };
  try {
    app.setVariant(recordVariant);
    const recorded = await runExisting(project, { appUrl: app.url, config });
    expect(recorded.exitCode).toBe(0);
    expect(calls).toBe(1);
    const entries = await readEntries(project);
    expect(entries).toHaveLength(1);
    const { entry } = entries[0]!;
    expect(entry!.payload.endPath).toBe('/library');
    expect(entry!.payload.verify).toEqual([
      { testId: 'notes', check: 'exact', expected: 'Meeting notes' },
      { testId: 'draft', check: 'hidden' },
    ]);
    calls = 0;
    app.setVariant(replayVariant);
    const replay = () => runExisting(project, { appUrl: app.url, config, runOptions: { strictCache: true } });
    const replayed = await (passes ? replay() : withAcceleratedClock(replay));
    expect(calls).toBe(0);
    const step = onlyActStep(replayed, TITLE);
    expect(replayed.exitCode).toBe(passes ? 0 : 2);
    const success = {
      status: 'passed',
      cache: { mode: 'self-finalized', replayedActions: 1, totalActions: 1 },
      metrics: { modelCalls: 0 },
      explanation: expect.stringContaining('zero-turn'),
    };
    expect(step).toMatchObject(passes ? success : {
      error: { code: 'REPLAY_STALE' },
      cache: { reason: 'end-mismatch' },
    });
  } finally {
    project.cleanup();
    await app.close();
  }
}, 120_000);
