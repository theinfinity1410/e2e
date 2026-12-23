import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TraceEntry } from '@e2e-dev/core/lib/cache/trace';
import { main } from '../../src/cli/index.ts';
import type { E2EConfig } from '../../src/index.ts';
import { loopCalls, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { counterTarget, createProject, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import {
  actSteps,
  cacheConfig,
  entriesFor,
  expectMissed,
  expectPassed,
  expectReplayed,
  flowByTitle,
  FLOWS,
  flowsModel,
  flowsSuite,
  handedOffNotice,
  onlyActStep,
  readEntries,
  replaceRecording,
  type Flow,
} from '../helpers/trace-cache.ts';

const FLOWS_FILE = 'tests/flows.e2e.ts';

async function counterEntryFile(project: FixtureProject): Promise<{ bytes: string; mtimeMs: number }> {
  const counter = (await readEntries(project)).filter(({ entry }) => entry.payload.recordedFor?.testId.endsWith('::increments the counter'));
  expect(counter).toHaveLength(1);
  const { file } = counter[0]!;
  return { bytes: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs };
}

const ENTRY_COUNT = FLOWS.reduce((total, flow) => total + flow.actions.length, 0);

describe('trace cache: every flow records on the first run and replays without a model on the second', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let recorded: RunOutcome;
  let recordedModelCalls = 0;
  let recordedArchive: TraceEntry | undefined;
  let recordedCounter: { bytes: string; mtimeMs: number } | undefined;
  let replayed: RunOutcome;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ [FLOWS_FILE]: flowsSuite(FLOWS, 'record') });
    recorded = await runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel()) });
    recordedModelCalls = loopCalls.length;
    [recordedArchive] = await entriesFor(project, 'archives a record');
    recordedCounter = await counterEntryFile(project);
    writeFileSync(path.join(project.dir, FLOWS_FILE), flowsSuite(FLOWS, 'replay'), 'utf8');
    app.setVariant('b');
    replayed = await runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel()) });
  }, 240_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('passes every flow on both runs and reports both in the schema', () => {
    expectPassed(recorded);
    expectPassed(replayed);
    assertValidReport(recorded.report);
    assertValidReport(replayed.report);
  });

  it('misses every step on the first run and writes one entry per act step', async () => {
    expect(recordedModelCalls).toBeGreaterThan(0);
    for (const flow of FLOWS) {
      const steps = actSteps(recorded, flow.title);
      expect(steps, flow.title).toHaveLength(flow.actions.length);
      for (const step of steps) {
        expect(step.cache, flow.title).toMatchObject({ mode: 'missed', reason: 'no-entry', replayedActions: 0 });
        expect(step.metrics?.modelCalls, flow.title).toBeGreaterThan(0);
      }
      expect(await entriesFor(project, flow.title), flow.title).toHaveLength(flow.actions.length);
    }
    expect(await readEntries(project)).toHaveLength(ENTRY_COUNT);
    expect((await readEntries(project)).map(({ entry }) => entry.schemaVersion)).toEqual(Array.from({ length: ENTRY_COUNT }, () => 'trace-2'));
  });

  it('replays every step on the second run with zero model calls across the whole run', async () => {
    expect(loopCalls).toHaveLength(0);
    for (const flow of FLOWS) {
      const steps = actSteps(replayed, flow.title);
      expect(steps.map((step) => step.cache?.totalActions), flow.title).toEqual(flow.actions);
      for (const [index, step] of steps.entries()) expectReplayed(step, flow.actions[index]!);
    }
    expect(await readEntries(project)).toHaveLength(ENTRY_COUNT);
  });

  it('never rewrites an entry the cache replayed whole: the file keeps its bytes and its modification time', async () => {
    expect(await counterEntryFile(project)).toEqual(recordedCounter);
  });

  it('keeps a unique() value as a slot in the typed text, the percent-encoded path, and the checks', async () => {
    const [entry] = await entriesFor(project, 'creates a company');
    const { payload } = entry!;
    expect(payload.actions.map((action) => action.name)).toEqual(['type', 'tap']);
    expect(payload.actions[0]).toMatchObject({ name: 'type', value: { param: '/name' } });
    expect(payload.startPath).toBe('/companies/new');
    expect(payload.endPath).toBe('/companies/{{param:/name|uri}}');
    expect(payload.verify).toEqual([{ role: 'heading', name: '{{param:/name}}', check: 'visible' }]);
    expect(JSON.stringify(entry)).not.toMatch(/E2E \d+ Company/u);
  });

  it('spells a unique() value in a query string the way the form submission did', async () => {
    const [entry] = await entriesFor(project, 'searches');
    const { payload } = entry!;
    expect(payload.endPath).toBe('/search?q={{param:/q|form}}');
    expect(payload.verify).toEqual([
      { role: 'heading', name: 'Results for {{param:/q}}', check: 'visible' },
      { role: 'status', name: 'Search state', check: 'exact', expected: 'done' },
    ]);
    expect(JSON.stringify(entry)).not.toMatch(/E2E[ +]\d+[ +]widget/u);
  });

  it('records the start path with the minted id the recording run opened; a replay under another id leaves the entry as recorded', async () => {
    expect(recordedArchive!.payload.startPath).toBe('/records/1a2b3c4d5e6f');
    expect(recordedArchive!.payload.verify).toContainEqual({ role: 'status', name: 'Record state', check: 'exact', expected: 'archived' });
    const [afterReplay] = await entriesFor(project, 'archives a record');
    expect(afterReplay!.payload).toEqual(recordedArchive!.payload);
  });

  it('records a placeholder-named field, unnamed twins by their place in their group, and same-named buttons by position', async () => {
    const [entry] = await entriesFor(project, 'fills the twins form');
    const targets = entry!.payload.actions.map((action) => ('target' in action ? action.target : undefined));
    expect(targets[0]).toMatchObject({ role: 'textbox', name: 'Nickname', placeholder: 'Nickname' });
    expect(targets[2]).toMatchObject({ role: 'textbox', within: 'Codenames', position: { index: 0, of: 2 } });
    expect(targets[3]).toMatchObject({ role: 'textbox', within: 'Codenames', position: { index: 1, of: 2 } });
    for (const anonymous of [targets[2], targets[3]]) {
      expect(anonymous?.name).toBeUndefined();
      expect(anonymous?.placeholder).toBeUndefined();
    }
    expect(targets[4]).toMatchObject({ role: 'button', name: 'Add', position: { index: 1, of: 3 } });
  });

  it('records a repeated control by the row it sits in', async () => {
    const [entry] = await entriesFor(project, 'reserves offer B');
    expect(entry!.payload.actions[0]).toMatchObject({ name: 'tap', target: { role: 'button', name: 'Reserve now', within: 'Offer B' } });
  });

  it('keeps the two entries of the mixed test apart and re-stages both after the replay', async () => {
    const entries = await entriesFor(project, 'mixes deterministic and agent steps');
    const expected = entries.map((entry) => entry.payload.verify.find((check) => check.name === 'Counter')?.expected).toSorted((a, b) => String(a).localeCompare(String(b)));
    expect(expected).toEqual(['1', '3']);
  });
});

describe('trace cache: fresh inputs on a reminder form', () => {
  const save: Flow = {
    title: 'save a reminder',
    open: () => '/reminders',
    body: `  const name = 'Daily';
  await agent.act('Save a reminder named {name} that repeats Daily', {
    params: { reminders: [{ name: unique(name) }] },
  });
  await expect(screen.getByRole('status')).toHaveAttribute('data-name', name);
  await expect(screen.getByRole('status')).toHaveAttribute('data-frequency', 'Daily');`,
    script: {
      'Save a reminder named {name} that repeats Daily': {
        act: ({ prompt }) => [
          { toolName: 'type_param', input: { target: nodeIdFor(prompt, /textbox "Name"/u), param: '/reminders/0/name' } },
          { toolName: 'select', input: { target: nodeIdFor(prompt, /combobox "Frequency"/u), value: 'Daily' } },
          { toolName: 'tap', input: { target: nodeIdFor(prompt, /button "Save"/u) } },
        ],
        done: /Saved/u,
        verify: ({ lastToolResult }) => [{ role: 'status', check: 'exact', expected: /Saved(?: Daily| Weekly)?/u.exec(lastToolResult)![0] }],
      },
    },
    actions: [3],
  };
  const remove: Flow = {
    title: 'delete a fixed row',
    open: () => '/reminders',
    body: `  await agent.act('Delete r1', { params: { unrelated: unique('r1') } });
  await expect(screen.getByTestId('r1')).toHaveCount(0);
  await expect(screen.getByTestId('r2')).toBeVisible();`,
    script: {
      'Delete r1': {
        act: ({ prompt }) => [{ toolName: 'tap', input: { target: nodeIdFor(prompt, /button "Delete"/u) } }],
        done: /Deleted r1/u,
        verify: () => [{ role: 'status', check: 'exact', expected: 'Deleted r1' }],
      },
    },
    actions: [1],
  };

  it('keeps a named receipt live when the name also identifies a fixed option', async () => {
    const app = await startFixtureApp();
    const receipt = { ...save, open: () => '/reminders?receipt' };
    const suite = flowsSuite([receipt], 'record');
    const project = createProject({ [FLOWS_FILE]: suite });
    const config = cacheConfig(flowsModel([receipt]));
    try {
      const first = await runExisting(project, { appUrl: app.url, config });
      expectPassed(first);
      expect(onlyActStep(first, receipt.title).cache?.notRecorded).toBe('param-collision');
      writeFileSync(path.join(project.dir, FLOWS_FILE), suite.replace("name = 'Daily'", "name = 'Weekly'"));
      const strict = await runExisting(project, { appUrl: app.url, config, runOptions: { strictCache: true } });
      expect(onlyActStep(strict, receipt.title).error?.code).toBe('REPLAY_MISSING');
      const live = await runExisting(project, { appUrl: app.url, config });
      expectPassed(live);
      expectMissed(onlyActStep(live, receipt.title), 'no-entry', 0);
    } finally {
      project.cleanup();
      await app.close();
    }
  }, 120_000);

  it('replays only the bound field and rejects an edited target before the first action', async () => {
    const app = await startFixtureApp();
    const flows = [save, remove];
    const suite = flowsSuite(flows, 'record');
    const project = createProject({ [FLOWS_FILE]: suite });
    const run = () => runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel(flows)) });
    try {
      expectPassed(await run());
      const entries = await readEntries(project);
      expect(entries).toHaveLength(1);
      const { entry } = entries[0]!;
      expect(entry.payload.actions[0]).toMatchObject({ target: { within: 'Reminder' }, value: { param: '/reminders/0/name' } });
      expect(entry.payload.actions[1]).toMatchObject({ value: 'Daily' });
      writeFileSync(path.join(project.dir, FLOWS_FILE), suite.replace("name = 'Daily'", "name = 'Weekly'").replace("unique('r1')", "unique('r2')"));
      const second = await run();
      expectPassed(second);
      expectReplayed(onlyActStep(second, save.title), 3);
      expectMissed(onlyActStep(second, remove.title), 'no-entry', 0);

      const actions = entry.payload.actions.map((action) =>
        action.name === 'tap' ? { ...action, target: { ...action.target, testId: '{{param:/reminders/0/name}}' } } : action,
      );
      await replaceRecording(entries[0]!, { ...entry.payload, actions });
      const edited = await run();
      expectPassed(edited);
      expectMissed(onlyActStep(edited, save.title), 'invalid-entry', 0);
    } finally {
      project.cleanup();
      await app.close();
    }
  }, 120_000);
});

const company = flowByTitle('creates a company');
const archives = flowByTitle('archives a record');

const DIVERGENCE: readonly Flow[] = [
  company,
  { ...archives, open: (variant) => (variant === 'replay' ? '/drafts/1a2b3c4d5e6f' : '/records/1a2b3c4d5e6f') },
  { ...archives, title: 'retires a record', open: () => '/records/2b3c4d5e6f7a' },
];

describe('trace cache: a changed screen hands the step to the agent, which re-records it, and --strict-cache fails it instead', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let strict: RunOutcome;
  let strictModelCalls = 0;
  let replayed: RunOutcome;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ [FLOWS_FILE]: flowsSuite(DIVERGENCE, 'record') });
    expectPassed(await runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel()) }));
    writeFileSync(path.join(project.dir, FLOWS_FILE), flowsSuite(DIVERGENCE, 'replay'), 'utf8');
    app.setVariant('renamed');
    strict = await runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel()), runOptions: { strictCache: true } });
    strictModelCalls = loopCalls.length;
    replayed = await runExisting(project, { appUrl: app.url, config: cacheConfig(flowsModel()) });
  }, 240_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('fails every diverged step with REPLAY_STALE, exit 2, without a model call or a retry', () => {
    expect(strict.exitCode).toBe(2);
    expect(strictModelCalls).toBe(0);
    for (const [title, reason] of [
      ['creates a company', 'target-not-found'],
      ['archives a record', 'wrong-context'],
      ['retires a record', 'target-not-found'],
    ] as const) {
      const step = onlyActStep(strict, title);
      expect(step.error?.code, title).toBe('REPLAY_STALE');
      expect(step.error?.message, title).toContain(reason);
      expect(step.error?.message, title).toContain('re-record it with a read-write run without --strict-cache and commit the changed entry under .e2e/cache');
      expect(step.cache?.reason, title).toBe(reason);
    }
  });

  it('passes every flow on the lenient run', () => {
    expectPassed(replayed);
  });

  it('replays the typing, hands off at the renamed button, and tells the model what already ran', async () => {
    const step = onlyActStep(replayed, 'creates a company');
    expect(step.cache).toMatchObject({ mode: 'agent-concluded', reason: 'target-not-found', replayedActions: 1, totalActions: 2 });
    expect(step.metrics?.modelCalls).toBeGreaterThan(0);
    const notice = handedOffNotice(loopCalls);
    expect(notice).toMatch(/target-not-found/u);
    expect(notice).toMatch(/\b1 of 2\b/u);
    const [entry] = await entriesFor(project, 'creates a company');
    expect(entry!.payload.actions).toHaveLength(2);
    expect(entry!.payload.actions[1]).toMatchObject({ name: 'tap', target: { name: 'Save' } });
  });

  it('misses with wrong-context on another route and records the new screen', async () => {
    const step = onlyActStep(replayed, 'archives a record');
    expectMissed(step, 'wrong-context', 1);
    expect(step.metrics?.modelCalls).toBeGreaterThan(0);
    const [entry] = await entriesFor(project, 'archives a record');
    expect(entry!.payload.startPath).toBe('/drafts/1a2b3c4d5e6f');
  });

  it('misses with target-not-found when the first control vanished, and heals the entry', async () => {
    const step = onlyActStep(replayed, 'retires a record');
    expectMissed(step, 'target-not-found', 1);
    const [entry] = await entriesFor(project, 'retires a record');
    expect(entry!.payload.actions[0]).toMatchObject({ name: 'tap', target: { role: 'button', name: 'Retire' } });
  });
});

const COUNTER_SUITE = flowsSuite([flowByTitle('increments the counter')], 'record');

describe('trace cache: --strict-cache fails a step whose key changed under its recording', () => {
  let project: FixtureProject;
  let oldKey = '';

  const counterConfig = (): E2EConfig => ({ ...cacheConfig(flowsModel()), targets: [counterTarget('counter')] });

  const rekeyed = (): E2EConfig => {
    const model = flowsModel();
    return { ...cacheConfig(model), targets: [counterTarget('counter')], agents: { default: { model, context: 'The counter starts at zero.' } } };
  };

  beforeAll(async () => {
    project = createProject({ [FLOWS_FILE]: COUNTER_SUITE });
    expectPassed(await runExisting(project, { config: counterConfig() }));
    const entries = await readEntries(project);
    expect(entries).toHaveLength(1);
    const { keyHash, entry } = entries[0]!;
    const recordedFor = entry.payload.recordedFor!;
    expect(recordedFor).toMatchObject({ callDigest: expect.stringMatching(/^[a-f0-9]{64}$/u), callIndex: 0 });
    const { testId, targetId } = recordedFor;
    await replaceRecording(entries[0]!, { ...entry.payload, recordedFor: { testId, targetId, callDigest: null } });
    const replayed = await runExisting(project, { config: counterConfig() });
    expectPassed(replayed);
    expectReplayed(onlyActStep(replayed, 'increments the counter'), 2);
    expect((await readEntries(project))[0]!.entry.payload.recordedFor).toEqual(recordedFor);
    oldKey = keyHash;
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
  });

  it('fails the step with REPLAY_STALE naming the old entry, without a model call', async () => {
    const outcome = await runExisting(project, { config: rekeyed(), runOptions: { strictCache: true } });
    expect(outcome.exitCode).toBe(2);
    expect(loopCalls).toHaveLength(0);
    const step = onlyActStep(outcome, 'increments the counter');
    expect(step.error?.code).toBe('REPLAY_STALE');
    expect(step.error?.message).toContain(`the store holds it under another cache key (key ${oldKey})`);
    expect(step.error?.message).toContain("since the agent's context (its context, or the test's agentContext) changed after it was recorded");
    expect(step.error?.message).toMatch(/commit the changed entry under \.e2e\/cache$/u);
    expect(step.cache?.reason).toBe('no-entry');
  }, 120_000);

  it('runs the step live without the flag, and a strict run then replays the new recording', async () => {
    const lenient = await runExisting(project, { config: rekeyed() });
    expectPassed(lenient);
    expect(loopCalls.length).toBeGreaterThan(0);
    expectMissed(onlyActStep(lenient, 'increments the counter'), 'no-entry', 0);
    expect(await readEntries(project)).toHaveLength(2);

    const strict = await runExisting(project, { config: rekeyed(), runOptions: { strictCache: true } });
    expectPassed(strict);
    expectReplayed(onlyActStep(strict, 'increments the counter'), 2);
  }, 120_000);
});

async function cacheCli(project: FixtureProject, command: 'ls' | 'stats'): Promise<string> {
  writeFileSync(
    path.join(project.dir, 'e2e.config.ts'),
    `import { defineEngine } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};\nexport default { targets: [{ name: 'web', engine: defineEngine({ name: 'stub', version: '1.0.0', platform: 'web', appIdentity: () => 'stub', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) }) }] };\n`,
    'utf8',
  );
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await main(['node', 'e2e', 'cache', command, '--config', path.join(project.dir, 'e2e.config.ts')]);
    return stripVTControlCharacters(stdout.mock.calls.map((call) => String(call[0])).join(''));
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = undefined;
  }
}

describe('trace cache: two targets keep separate entries', () => {
  let project: FixtureProject;

  const twoTargets = (): E2EConfig => ({
    ...cacheConfig(flowsModel()),
    targets: [counterTarget('web'), counterTarget('web-b')],
  });

  beforeAll(() => {
    project = createProject({ [FLOWS_FILE]: COUNTER_SUITE });
  });

  afterAll(() => {
    project?.cleanup();
  });

  it('records one entry per target and lists both', async () => {
    const outcome = await runExisting(project, { config: twoTargets() });
    expectPassed(outcome);
    expect(outcome.results.map((result) => result.target.name).toSorted()).toEqual(['web', 'web-b']);
    const entries = await readEntries(project);
    expect(entries.map(({ entry }) => entry.payload.recordedFor?.targetId).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(['web', 'web-b']);
    const listing = await cacheCli(project, 'ls');
    expect(listing).toMatch(/increments the counter\s+web\s+/u);
    expect(listing).toMatch(/increments the counter\s+web-b\s+/u);
  }, 120_000);

  it('replays on both targets without a model call', async () => {
    const outcome = await runExisting(project, { config: twoTargets() });
    expectPassed(outcome);
    expect(loopCalls).toHaveLength(0);
    for (const result of outcome.results) {
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expectReplayed(step, 2);
    }
  }, 120_000);
});

describe('trace cache: --repeat-each records on the first repeat and replays on the second', () => {
  let project: FixtureProject;

  beforeAll(() => {
    project = createProject({ [FLOWS_FILE]: COUNTER_SUITE });
  });

  afterAll(() => {
    project?.cleanup();
  });

  it('serves the second repeat from the entry the first one confirmed', async () => {
    const outcome = await runExisting(project, {
      config: { ...cacheConfig(flowsModel()), targets: [counterTarget('counter')] },
      runOptions: { repeatEach: 2 },
    });
    expectPassed(outcome);
    expect(outcome.results).toHaveLength(2);
    expectMissed(onlyActStep(outcome, 'increments the counter', 0), 'no-entry', 0);
    expectReplayed(onlyActStep(outcome, 'increments the counter', 1), 2);
    expect(await readEntries(project)).toHaveLength(1);
  }, 120_000);
});
