import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelInstance } from '@e2e-dev/core/lib/types';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { installFakeLoopModel, loopCalls, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, counterTarget, createProject, runExisting, type FixtureProject } from '../helpers/run-project.ts';
import { onlyActStep, readEntries } from '../helpers/trace-cache.ts';
import { ListReporter } from '../../src/report/list.ts';

const TITLE = 'model provenance';
const SUITE = `import { test, expect } from 'e2e';
test('${TITLE}', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status', 'Counter')).toHaveText('2');
});

`;

function counterModel(modelId: string): ModelInstance {
  const model = installFakeLoopModel((call) => {
    const screen = call.lastToolResult === '' ? call.prompt : call.lastToolResult;
    if (/"Counter" text="2"/u.test(screen)) {
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'the counter shows 2', verify: [{ role: 'status', name: 'Counter', check: 'exact', expected: '2' }] } }];
    }
    const target = nodeIdFor(screen, /button "Increment"/u);
    const remaining = /"Counter" text="1"/u.test(screen) ? 1 : 2;
    return Array.from({ length: remaining }, () => ({ toolName: 'tap', input: { target } }));
  });
  return { ...model, modelId };
}

describe('model attribution on replay', () => {
  let project: FixtureProject;
  let recording: Awaited<ReturnType<typeof readEntries>>[number];
  let original: string;
  const source = { provider: 'fake-loop', model: 'model-A' };

  beforeAll(async () => {
    project = createProject({ 'tests/provenance.e2e.ts': SUITE });
    const recorded = await runExisting(project, { config: { targets: [counterTarget('counter')], agents: { default: { model: counterModel('model-A') } } } });
    expect(recorded.exitCode).toBe(0);
    const [entry] = await readEntries(project);
    expect(entry!.entry.payload.recordedBy).toEqual(source);
    recording = entry!;
    original = readFileSync(recording.file, 'utf8');
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
  });

  it('replays a recording without a model and fails before replay with --no-cache', async () => {
    const config = { targets: [counterTarget('counter')] };
    const replayed = await runExisting(project, { config });
    expect(replayed.exitCode).toBe(0);
    expect(onlyActStep(replayed, TITLE).cache?.mode).toBe('self-finalized');

    const missed = await runExisting(project, { config, runOptions: { cacheDir: 'empty-cache' } });
    expect(missed.report.run.errors).toEqual([
      expect.objectContaining({ code: 'MODEL_UNAVAILABLE', message: expect.stringContaining('agent.act') }),
    ]);

    const uncached = await runExisting(project, { config, runOptions: { noCache: true } });
    expect(uncached.report.run.errors.map((error) => error.code)).toEqual(['MODEL_UNAVAILABLE']);
    expect(uncached.results[0]?.attempts[0]?.steps.some((step) => step.api === 'agent.act')).toBe(false);
  });

  it.each(['same', 'different', 'legacy', 'null', 'invalid-model', 'missing-provider', 'blank-model', 'oversized-provider', 'oversized-model'])('reports recording attribution without changing replay, %s', async (mode) => {
    const { file } = recording;
    const known = mode === 'same' || mode === 'different';
    const invalid: Record<string, unknown> = {
      null: null, 'invalid-model': { provider: 'test', model: 1 }, 'missing-provider': { model: 'test' },
      'blank-model': { provider: 'test', model: ' ' }, 'oversized-provider': { provider: 'x'.repeat(301), model: 'A' }, 'oversized-model': { provider: 'test', model: 'x'.repeat(301) },
    };
    const document = parseDocument(original);
    if (mode === 'legacy') document.deleteIn(['metadata', 'recordedBy']);
    else if (!known) document.setIn(['metadata', 'recordedBy'], invalid[mode]);
    const before = known ? original : document.toString();
    writeFileSync(file, before);
    const lines: string[] = [];
    const list = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
    const replayed = await runExisting(project, {
      config: {
        targets: [counterTarget('counter')],
        agents: { default: { model: counterModel(mode === 'same' ? 'model-A' : 'model-B') } }, cache: { mode: 'read-write', strict: true }, trace: 'on',
        reporters: [{ name: 'capture', onEvent: (event) => list.handle(event) }],
      },
    });
    expect(replayed.exitCode).toBe(0);
    expect(loopCalls).toHaveLength(0);
    const step = onlyActStep(replayed, TITLE);
    expect(step.cache?.mode).toBe('self-finalized');
    expect(step.cache?.recordedBy).toEqual(known ? source : undefined);
    expect(step.model).toBeUndefined();
    const replayLine = expect.stringContaining('replayed · recorded with fake-loop/model-A');
    expect(lines.filter((line) => line.includes('recorded with'))).toEqual(mode === 'different' ? [replayLine] : []);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const traces = contentsUnder(path.join(project.dir, '.e2e/results')).filter(([name]) => name.endsWith('trace.md'));
    expect(traces.some(([, text]) => text.includes('recorded with `fake-loop/model-A`'))).toBe(known);
    assertValidReport(replayed.report);
  });
});

it.each([true, false])('attributes an executor to its configured model only, configured=%s', async (configured) => {
  const project = createProject({ 'tests/provenance.e2e.ts': SUITE });
  let calls = 0;
  const executor: StepExecutor = {
    name: 'mixed-model', version: '1', cache: 'inherit',
    ...(configured ? { model: counterModel('text-model') } : {}),
    async runStep(ctx) {
      calls += 1;
      ctx.budgets.recordModelCall(configured ? { provider: 'fake-loop', modelId: 'text-model' } : undefined);
      const observed = await ctx.observe();
      const target = { id: nodeIdFor(observed.text, /button "Increment"/u) };
      await ctx.actions.tap(target);
      await ctx.actions.tap(target);
      ctx.budgets.recordModelCall(configured ? { provider: 'decision-provider', modelId: 'decision-model' } : undefined);
      return { status: 'passed', summary: 'the counter shows 2', verify: [{ role: 'status', name: 'Counter', check: 'exact', expected: '2' }] };
    },
  };
  const lines: string[] = [];
  const list = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
  const config = { targets: [counterTarget('counter')], agents: { default: { executor } }, reporters: [{ name: 'capture', onEvent: (event: Parameters<ListReporter['handle']>[0]) => list.handle(event) }] };
  try {
    const recorded = await runExisting(project, { config });
    expect(recorded.exitCode).toBe(0);
    const [entry] = await readEntries(project);
    expect(entry!.entry.payload.recordedBy).toEqual(configured ? { provider: 'fake-loop', model: 'text-model' } : undefined);
    expect(onlyActStep(recorded, TITLE).model).toMatchObject(configured ? { provider: 'decision-provider', model: 'decision-model', calls: 2 } : { provider: 'mixed-model', model: 'mixed-model', calls: 2 });
    lines.length = 0;
    const replayed = await runExisting(project, { config });
    expect(replayed.exitCode).toBe(0);
    expect(calls).toBe(1);
    expect(onlyActStep(replayed, TITLE).cache?.recordedBy).toEqual(entry!.entry.payload.recordedBy);
    expect(lines.filter((line) => line.includes('recorded with'))).toEqual([]);
    assertValidReport(replayed.report);
  } finally {
    project.cleanup();
  }
});
