import { describe, expect, it } from 'vitest';
import { decideTraceReplay } from '@e2e-dev/core/lib/cache/decide';
import {
  buildTraceEntry,
  MAX_TRACE_ACTIONS,
  MAX_TRACE_INPUT_CHARS,
  type ActionTrace,
  type RecordedAction,
  type TraceEntry,
} from '@e2e-dev/core/lib/cache/trace';
import { readTraceEntry } from '@e2e-dev/core/lib/cache/trace-read';

const tap: RecordedAction = {
  name: 'tap',
  summary: 'tap button "Upgrade"',
  target: { role: 'button', name: 'Upgrade' },
};

const navigate: RecordedAction = {
  name: 'navigate',
  summary: 'navigate to "/billing"',
  url: '/billing',
};

const gap: RecordedAction = { name: 'tool', summary: 'tool seed_cart' };

function trace(overrides: Partial<ActionTrace> = {}): ActionTrace {
  return {
    verify: [{ text: 'Upgraded', check: 'visible' }],
    actions: [tap],
    executor: { name: 'example-agent', version: '1' },
    summary: 'upgraded the plan',
    startPath: '/settings',
    ...overrides,
  };
}

function roundTrip(payload: ActionTrace): unknown {
  return JSON.parse(JSON.stringify(buildTraceEntry(payload)));
}

function entryOf(payload: ActionTrace): TraceEntry {
  const entry = readTraceEntry(roundTrip(payload));
  expect(entry).toBeDefined();
  return entry!;
}

describe('trace-2 entry', () => {
  it.each(['provider', 'model'] as const)('bounds recorded %s without losing the hit', (field) => {
    const recordedBy = { provider: 'test', model: 'A', [field]: 'x'.repeat(300) };
    expect(entryOf(trace({ recordedBy })).payload.recordedBy).toEqual(recordedBy);
    expect(entryOf(trace({ recordedBy: { ...recordedBy, [field]: 'x'.repeat(301) } })).payload.recordedBy).toBeUndefined();
  });

  it.each([{ provider: '', model: 'A' }, { provider: 'test', model: '' }, { provider: ' ', model: 'A' }, { provider: 'test', model: '  ' }])('ignores blank recording identity %j without losing the hit', (recordedBy) => {
    expect(entryOf(trace({ recordedBy })).payload.recordedBy).toBeUndefined();
  });

  it('round-trips every action variant through JSON', () => {
    const target = { role: 'textbox', name: 'Email' };
    const actions: RecordedAction[] = [
      navigate,
      tap,
      { name: 'type', summary: 'type "x" into textbox', target, value: 'x' },
      { name: 'typeSecret', summary: 'fill secret "pw"', target, secret: 'pw' },
      { name: 'press', summary: 'press "Enter"', target, key: 'Enter' },
      { name: 'select', summary: 'select "Pro"', target, value: 'Pro' },
      { name: 'scroll', summary: 'scroll down', direction: 'down' },
      { name: 'scroll', summary: 'scroll up on list', direction: 'up', target },
      gap,
    ];
    const entry = entryOf(trace({ actions }));
    expect(entry.schemaVersion).toBe('trace-2');
    expect(entry.payload.actions).toEqual(actions);
    expect(entry.payload.executor).toEqual({ name: 'example-agent', version: '1' });
    expect(entry.payload.startPath).toBe('/settings');
  });

  it('round-trips an empty typed value: clearing a field is a recordable action', () => {
    const target = { role: 'textbox', name: 'Name' };
    const actions: RecordedAction[] = [
      { name: 'type', summary: 'clear textbox', target, value: '' },
      { name: 'typeText', summary: 'clear the focused field', value: '', replace: true },
    ];
    expect(entryOf(trace({ actions })).payload.actions).toEqual(actions);
  });

  it('round-trips a space press: a single character is a key, whitespace included', () => {
    const target = { role: 'checkbox', name: 'Remember me' };
    const actions: RecordedAction[] = [
      { name: 'press', summary: 'press " "', target, key: ' ' },
      { name: 'pressKey', summary: 'press " " in the focused field', key: ' ' },
    ];
    expect(entryOf(trace({ actions })).payload.actions).toEqual(actions);
  });

  it('round-trips replay checks and both locations without clipping a long query', () => {
    const verify = [
      { role: 'switch', name: 'Email notifications', check: 'checked' },
      { testId: 'banner', check: 'exact', expected: 'Saved' },
    ] as const;
    const startPath = `/search?q=${'x'.repeat(1_000)}`;
    const entry = entryOf(trace({ startPath, endPath: '/settings', verify }));
    expect(entry.payload).toMatchObject({ startPath, endPath: '/settings', verify });
  });

  it('drops unknown fields instead of carrying them', () => {
    const document = roundTrip(trace()) as Record<string, unknown>;
    document['extra'] = 'x';
    (document['payload'] as Record<string, unknown>)['extra'] = 'x';
    const entry = readTraceEntry(document);
    expect(entry).toBeDefined();
    expect(JSON.stringify(entry)).not.toContain('"extra"');
  });

  it.each([
    ['not an object', 'nope'],
    ['wrong schema version', { ...buildTraceEntry(trace()), schemaVersion: 'trace-1' }],
    ['missing createdAt', { schemaVersion: 'trace-2', payload: trace() }],
    ['unparseable createdAt', { schemaVersion: 'trace-2', createdAt: 'not-a-date', payload: trace() }],
    ['empty actions', withPayload({ actions: [] })],
    [
      'too many actions',
      withPayload({ actions: Array.from({ length: MAX_TRACE_ACTIONS + 1 }, () => ({ ...tap })) }),
    ],
    ['unknown action name', withPayload({ actions: [{ ...tap, name: 'click' }] })],
    ['tap without a target', withPayload({ actions: [{ name: 'tap', summary: 'tap' }] })],
    ['type without a value', withPayload({ actions: [{ ...tap, name: 'type' }] })],
    ['type with a literal and a param', withPayload({ actions: [{ ...tap, name: 'type', value: 'Daily', param: '/name' }] })],
    ['type with an invalid reference', withPayload({ actions: [{ ...tap, name: 'type', value: { param: 'name' } }] })],
    ['select with an empty value', withPayload({ actions: [{ name: 'select', summary: 's', target: { role: 'x' }, value: '' }] })],
    [
      'oversized input value',
      withPayload({
        actions: [{ name: 'type', summary: 'type', target: { role: 'x' }, value: 'v'.repeat(MAX_TRACE_INPUT_CHARS + 1) }],
      }),
    ],
    ['resize below the viewport limits', withPayload({ actions: [{ name: 'resize', summary: 'r', size: { width: 100, height: 844 } }] })],
    ['resize above the viewport limits', withPayload({ actions: [{ name: 'resize', summary: 'r', size: { width: 390, height: 5000 } }] })],
    ['bad scroll direction', withPayload({ actions: [{ name: 'scroll', summary: 's', direction: 'diagonal' }] })],
    ['empty summary', withPayload({ summary: '  ' })],
    ['oversized summary', withPayload({ summary: 'x'.repeat(400) })],
    ['non-string descriptor field', withPayload({ actions: [{ name: 'tap', summary: 'tap', target: { role: 7 } }] })],
    ['empty descriptor', withPayload({ actions: [{ name: 'tap', summary: 'tap', target: {} }] })],
    ['missing executor name', withPayload({ executor: { name: '' } })],
    ['hidden alone cannot prove the action', withPayload({ verify: [{ role: 'button', name: 'Pay', check: 'hidden' }] })],
    ['a substring alone also accepts Not Paid', withPayload({ verify: [{ testId: 'outcome', check: 'contains', expected: 'Paid' }] })],
    ['missing checks', withPayload({ verify: undefined })],
    ['no checks on a complete trace', withPayload({ verify: [] })],
    ['invalid check alongside a valid one', withPayload({ verify: [...trace().verify, { testId: 'banner', check: 'contains' }] })],
    ['oversized start path', withPayload({ startPath: `/${'x'.repeat(MAX_TRACE_INPUT_CHARS + 1)}` })],
  ])('rejects %s', (_label, document) => {
    expect(readTraceEntry(document)).toBeUndefined();
  });
});

describe('trace-2 callTool entry', () => {
  const call: RecordedAction = {
    name: 'callTool',
    summary: 'tool read_inbox',
    tool: 'read_inbox',
    input: { to: 'ada@test' },
    outputDigest: 'a'.repeat(64),
  };

  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;

  it.each<[string, Record<string, unknown>]>([
    ['a path the tool cannot enforce', { onPath: '/checkout' }],
    ['no output digest', { outputDigest: undefined }],
    ['an input past the size cap', { input: { body: 'x'.repeat(17_000) } }],
    ['an input holding NaN', { input: { item: Number.NaN } }],
    ['an input holding a Date', { input: { item: new Date('2026-01-02T00:00:00.000Z') } }],
    ['an input holding a cycle', { input: { item: cyclic } }],
  ])('reads a stored tool call with %s as an invalid entry', (_label, change) => {
    const raw = roundTrip(trace({ actions: [call, tap] })) as { payload: { actions: Record<string, unknown>[] } };
    Object.assign(raw.payload.actions[0] ?? {}, change);
    expect(readTraceEntry(raw)).toBeUndefined();
  });
});

function withPayload(overrides: Record<string, unknown>): unknown {
  const raw = roundTrip(trace()) as Record<string, unknown>;
  Object.assign(raw['payload'] as Record<string, unknown>, overrides);
  return raw;
}

describe('decideTraceReplay', () => {
  it('never replays a truncated trace', () => {
    expect(decideTraceReplay(entryOf(trace({ truncated: true, verify: [] })), '/settings')).toEqual({
      action: 'miss',
      reason: 'truncated',
    });
  });

  it('enforces the start-path precondition when the trace does not open with navigate', () => {
    const entry = entryOf(trace());
    expect(decideTraceReplay(entry, '/settings').action).toBe('replay');
    expect(decideTraceReplay(entryOf(trace({ startPath: '/orders/42' })), '/orders/43917#top').action).toBe('replay');
    for (const currentPath of ['/other', undefined]) {
      expect(decideTraceReplay(entry, currentPath)).toEqual({
        action: 'miss',
        reason: 'wrong-context',
      });
    }
  });

  it('replays a navigate-opening trace from anywhere', () => {
    const entry = entryOf(trace({ actions: [navigate, tap] }));
    expect(decideTraceReplay(entry, '/other').action).toBe('replay');
    expect(decideTraceReplay(entry, undefined).action).toBe('replay');
  });

  it.each<[string, RecordedAction]>([
    ['a gap', gap],
    ['a resize', { name: 'resize', summary: 'resize the viewport to 390x844', size: { width: 390, height: 844 } }],
    ['a read-only tool call', { name: 'callTool', summary: 'tool lookup_item', tool: 'lookup_item', input: { item: 'book' }, outputDigest: 'a'.repeat(64) }],
  ])('replays a trace that opens with %s and then navigates from anywhere, and holds one that opens with it and then taps to its start path', (_label, opener) => {
    expect(decideTraceReplay(entryOf(trace({ actions: [opener, navigate] })), '/elsewhere').action).toBe('replay');
    expect(decideTraceReplay(entryOf(trace({ actions: [opener, tap] })), '/elsewhere')).toEqual({ action: 'miss', reason: 'wrong-context' });
  });

  it('requires a recorded start path for a non-navigating trace', () => {
    const { startPath: _startPath, ...rest } = trace();
    expect(decideTraceReplay(entryOf(rest), '/settings')).toEqual({
      action: 'miss',
      reason: 'wrong-context',
    });
  });
});
