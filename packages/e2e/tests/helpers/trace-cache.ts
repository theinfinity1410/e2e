/**
 * What the trace-cache suites share: the flows a scripted model records and
 * replays through the real browser engine, the model that acts them out, the
 * config they run under, and the readers of what a run reported and what the
 * store holds.
 */

import path from 'node:path';
import { expect } from 'vitest';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import type { ActionTrace, TraceEntry } from '@e2e-dev/core/lib/cache/trace';
import type { E2EConfig, ModelInstance } from '../../src/index.ts';
import type { StepCacheInfo, StepRecord } from '@e2e-dev/core/lib/run/steps';
import { installFakeLoopModel, nodeIdFor, type LoopCall, type LoopToolCall } from './fake-loop-model.ts';
import { resultByTitle, type FixtureProject, type RunOutcome } from './run-project.ts';

export type Variant = 'record' | 'replay';

export interface ScriptedFlow {
  readonly act: (call: LoopCall) => LoopToolCall[];
  readonly done: RegExp;
  readonly verify: (call: LoopCall) => ActionTrace['verify'];
}

export interface FlowSource {
  readonly title: string;
  readonly open: (variant: Variant) => string | undefined;
  readonly body: string;
}

export interface Flow extends FlowSource {
  readonly script: Readonly<Record<string, ScriptedFlow>>;
  readonly actions: readonly number[];
}

function paramsOf(call: LoopCall): Record<string, string> {
  const json = /^Step parameters:\n(.*)$/mu.exec(call.prompt)?.[1];
  return json === undefined ? {} : (JSON.parse(json) as Record<string, string>);
}

function instructionOf(call: LoopCall): string {
  return /^Execute this test step: (.*)$/mu.exec(call.prompt)?.[1] ?? '';
}

function nodeIdsFor(prompt: string, pattern: RegExp): string[] {
  return prompt
    .split('\n')
    .filter((line) => pattern.test(line))
    .map((line) => /#(\S+)/u.exec(line)![1]!);
}

function reserveButtonFor(prompt: string, offer: string): string {
  const lines = prompt.split('\n');
  const row = lines.findIndex((line) => line.includes(`text="Offer ${offer}"`));
  const button = lines.slice(row + 1).find((line) => line.includes('button "Reserve now"'));
  return /#(\S+)/u.exec(button!)![1]!;
}

export function handedOffNotice(calls: readonly LoopCall[]): string {
  for (const call of calls) {
    const notice = /^Replay stopped .*$/mu.exec(call.prompt)?.[0];
    if (notice !== undefined) return notice;
  }
  throw new Error(`no model call carried the hand-off notice; prompts opened with: ${calls.map(instructionOf).join(', ')}`);
}

const tap = (target: string): LoopToolCall => ({ toolName: 'tap', input: { target } });
const type = (target: string, value: string): LoopToolCall => ({ toolName: 'type', input: { target, value } });

const statusCheck = (name: string, expected: string): ScriptedFlow['verify'] =>
  () => [{ role: 'status', name, check: 'exact', expected }];

const incrementTwice: ScriptedFlow = {
  act: (call) => {
    const id = nodeIdFor(call.prompt, /button "Increment"/u);
    return [tap(id), tap(id)];
  },
  done: /"Counter" text="2"/u,
  verify: statusCheck('Counter', '2'),
};

const archive: ScriptedFlow = {
  act: (call) => [tap(nodeIdFor(call.prompt, /button "(Archive|Retire)"/u))],
  done: /"Record state" text="archived"/u,
  verify: statusCheck('Record state', 'archived'),
};

export const FLOWS: readonly Flow[] = [
  {
    title: 'increments the counter',
    open: () => undefined,
    body: `  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status', { name: 'Counter' })).toHaveText('2');`,
    script: { 'increment the counter twice': incrementTwice },
    actions: [2],
  },
  {
    title: 'creates a company',
    open: () => '/companies/new',
    body: `  const name = 'E2E ' + String(Date.now()) + ' Company';
  await agent.act('create a company named {name}', { params: { name: unique(name) } });
  await expect(screen.getByRole('heading', { name })).toBeVisible();`,
    script: {
      'create a company named {name}': {
        act: (call) => {
          const submit = tap(nodeIdFor(call.prompt, /button "(Create|Save)"/u));
          if (call.prompt.includes('Replay stopped')) return [submit];
          return [type(nodeIdFor(call.prompt, /textbox "Company name"/u), paramsOf(call)['name']!), submit];
        },
        done: /"Company state" text="created"/u,
        verify: (call) => [{ role: 'heading', name: paramsOf(call)['name']!, check: 'visible' }],
      },
    },
    actions: [2],
  },
  {
    title: 'searches',
    open: () => '/search',
    body: `  const q = 'E2E ' + String(Date.now()) + ' widget';
  await agent.act('search for {q}', { params: { q: unique(q) } });
  await expect(screen.getByRole('heading', { name: 'Results for ' + q })).toBeVisible();`,
    script: {
      'search for {q}': {
        act: (call) => [type(nodeIdFor(call.prompt, /textbox "Query"/u), paramsOf(call)['q']!), tap(nodeIdFor(call.prompt, /button "Search"/u))],
        done: /"Search state" text="done"/u,
        verify: (call) => [
          { role: 'heading', name: 'Results for ' + paramsOf(call)['q']!, check: 'visible' },
          { role: 'status', name: 'Search state', check: 'exact', expected: 'done' },
        ],
      },
    },
    actions: [2],
  },
  {
    title: 'archives a record',
    open: (variant) => (variant === 'replay' ? '/records/9f8e7d6c5b4a' : '/records/1a2b3c4d5e6f'),
    body: `  await agent.act('archive this record');
  await expect(screen.getByRole('status', { name: 'Record state' })).toHaveText('archived');`,
    script: { 'archive this record': archive },
    actions: [1],
  },
  {
    title: 'refreshes the feed',
    open: () => '/feed',
    body: `  await agent.act('refresh the feed');
  await expect(screen.getByRole('status', { name: 'Marker' })).toHaveText('refreshed');`,
    script: {
      'refresh the feed': {
        act: (call) => [tap(nodeIdFor(call.prompt, /button "Refresh feed"/u))],
        done: /"Marker" text="refreshed"/u,
        verify: statusCheck('Marker', 'refreshed'),
      },
    },
    actions: [1],
  },
  {
    title: 'fills the twins form',
    open: () => '/twins-form',
    body: `  await agent.act('fill in the twins form');
  await expect(screen.getByRole('status', { name: 'Summary' })).toHaveText('nickname=ada motto=carpe diem first=quill second=ember picked=2');`,
    script: {
      'fill in the twins form': {
        act: (call) => {
          const [first, second] = nodeIdsFor(call.prompt, /^\s*#\S+ textbox\s*$/u);
          const adds = nodeIdsFor(call.prompt, /button "Add"/u);
          return [
            type(nodeIdFor(call.prompt, /textbox "Nickname"/u), 'ada'),
            type(nodeIdFor(call.prompt, /textbox "Motto"/u), 'carpe diem'),
            type(first!, 'quill'),
            type(second!, 'ember'),
            tap(adds[1]!),
            tap(nodeIdFor(call.prompt, /button "Submit"/u)),
          ];
        },
        done: /"Summary" text="nickname=ada/u,
        verify: statusCheck('Summary', 'nickname=ada motto=carpe diem first=quill second=ember picked=2'),
      },
    },
    actions: [6],
  },
  {
    title: 'reserves offer B',
    open: () => '/repeats',
    body: `  await expect(screen.getByText('Chat with us')).toBeVisible();
  await agent.act('reserve offer B');
  await expect(screen.getByRole('status', { name: 'Picked' })).toHaveText('B');`,
    script: {
      'reserve offer B': {
        act: (call) => [tap(reserveButtonFor(call.prompt, 'B'))],
        done: /"Picked" text="B"/u,
        verify: statusCheck('Picked', 'B'),
      },
    },
    actions: [1],
  },
  {
    title: 'clears a field',
    open: () => '/clear-field',
    body: `  await agent.act('type a draft, then clear it');
  await expect(screen.getByRole('status', { name: 'Draft state' })).toHaveText('cleared');`,
    script: {
      'type a draft, then clear it': {
        act: (call) => {
          const draft = nodeIdFor(call.prompt, /textbox "Draft"/u);
          return [type(draft, 'draft'), type(draft, '')];
        },
        done: /"Draft state" text="cleared"/u,
        verify: statusCheck('Draft state', 'cleared'),
      },
    },
    actions: [2],
  },
  {
    title: 'mixes deterministic and agent steps',
    open: () => undefined,
    body: `  await agent.act('increment the counter once');
  await expect(screen.getByRole('status', { name: 'Counter' })).toHaveText('1');
  await screen.getByRole('button', { name: 'Increment' }).click();
  await expect(screen.getByRole('status', { name: 'Counter' })).toHaveText('2');
  await agent.act('increment the counter one more time');
  await expect(screen.getByRole('status', { name: 'Counter' })).toHaveText('3');`,
    script: {
      'increment the counter once': {
        act: (call) => [tap(nodeIdFor(call.prompt, /button "Increment"/u))],
        done: /"Counter" text="1"/u,
        verify: statusCheck('Counter', '1'),
      },
      'increment the counter one more time': {
        act: (call) => [tap(nodeIdFor(call.prompt, /button "Increment"/u))],
        done: /"Counter" text="3"/u,
        verify: statusCheck('Counter', '3'),
      },
    },
    actions: [1, 1],
  },
];

export function flowByTitle(title: string): Flow {
  const flow = FLOWS.find((candidate) => candidate.title === title);
  if (flow === undefined) throw new Error(`no flow titled "${title}"`);
  return flow;
}

export function flowsSuite(flows: readonly FlowSource[], variant: Variant): string {
  const tests = flows.map((flow) => {
    const open = flow.open(variant);
    return `test(${JSON.stringify(flow.title)}, async ({ app, agent, screen }) => {
  await ${open === undefined ? 'app.open()' : `screen.navigate(${JSON.stringify(open)})`};
${flow.body}
});`;
  });
  return `import { test, expect, unique } from 'e2e';\n\n${tests.join('\n\n')}\n`;
}

export function flowsModel(flows: readonly Flow[] = FLOWS): ModelInstance {
  const scripts = new Map(flows.flatMap((flow) => Object.entries(flow.script)));
  return installFakeLoopModel((call) => {
    const instruction = instructionOf(call);
    const flow = scripts.get(instruction);
    if (flow === undefined) throw new Error(`unscripted instruction: ${instruction}`);
    if (flow.done.test(call.lastToolResult)) return [{ toolName: 'complete_step', input: { status: 'passed', verify: flow.verify(call), summary: `done: ${instruction}` } }];
    if (call.lastToolResult !== '') throw new Error(`"${instruction}" did not reach its end state:\n${call.lastToolResult}`);
    return flow.act(call);
  });
}

export function cacheConfig(model: ModelInstance): Omit<E2EConfig, 'targets'> {
  return { tests: 'tests/**/*.e2e.ts', agents: { default: { model } }, cache: 'read-write' };
}

interface StoredEntry {
  readonly file: string;
  readonly keyHash: string;
  readonly entry: TraceEntry;
}

/** Read recordings through the same decoder as replay, preserving the path for byte-level assertions. */
export async function readEntries(project: FixtureProject | string): Promise<StoredEntry[]> {
  const directory = typeof project === 'string' ? project : path.join(project.dir, '.e2e', 'cache');
  const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
  return (await store.recordings()).map(({ name, keyHash, read }) => {
    if (read.status !== 'hit' || keyHash === undefined) throw new Error('Cannot read ' + name + ': ' + JSON.stringify(read));
    return { file: path.join(directory, name), keyHash, entry: read.entry };
  });
}

/** Seed an older recording through the store so it can be replaced by a successful run. */
export async function replaceRecording(recording: StoredEntry, payload: ActionTrace): Promise<void> {
  const directory = path.dirname(recording.file);
  const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
  if (!await store.write(recording.keyHash, payload)) throw new Error('Cannot replace ' + recording.file);
}

/** The entries recorded for one test, by the title its id carries, in file order. */
export async function entriesFor(project: FixtureProject, title: string): Promise<TraceEntry[]> {
  return (await readEntries(project))
    .map(({ entry }) => entry)
    .filter((entry) => {
      const testId = entry.payload.recordedFor?.testId ?? '';
      return testId.slice(testId.indexOf('::') + 2) === title;
    });
}

export function actSteps(outcome: RunOutcome, title: string, repeat = 0): StepRecord[] {
  return resultByTitle(outcome, title, repeat).attempts.at(-1)!.steps.filter((step) => step.api === 'agent.act');
}

export function onlyActStep(outcome: RunOutcome, title: string, repeat = 0): StepRecord {
  const steps = actSteps(outcome, title, repeat);
  expect(steps).toHaveLength(1);
  return steps[0]!;
}

export function expectPassed(outcome: RunOutcome): void {
  const failures = outcome.results.flatMap((result) =>
    result.attempts.flatMap((attempt) => (attempt.error === undefined ? [] : [`${result.test.title}: ${attempt.error.message}`])),
  );
  expect(failures, JSON.stringify(outcome.report.run.errors)).toEqual([]);
  expect(outcome.exitCode).toBe(0);
}

export function expectReplayed(step: StepRecord, actions: number): void {
  expect(step.status).toBe('passed');
  expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: actions, totalActions: actions });
  expect(step.metrics?.modelCalls).toBe(0);
  expect(step.explanation).toContain('zero-turn');
}

export function expectMissed(step: StepRecord, reason: NonNullable<StepCacheInfo['reason']>, totalActions: number): void {
  expect(step.cache).toMatchObject({ mode: 'missed', reason, replayedActions: 0, totalActions });
}
