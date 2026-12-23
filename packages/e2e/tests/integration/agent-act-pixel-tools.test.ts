import { afterAll, aroundAll, beforeAll, describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { defineEngine, type LocatorAction, type NodeRef } from '@e2e-dev/core/lib/engine/index';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { installFakeLoopModel, loopCalls, type LoopCall } from '../helpers/fake-loop-model.ts';
import { resultByTitle, runProject, type FixtureProject } from '../helpers/run-project.ts';
import type { RunOutcome } from '../helpers/run-project.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';

const SUITE = `import { test, credentials, expect, unique } from 'e2e';

test('taps a canvas pin the tree does not list', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('pick the red pin on the map', {
    onAction: ({ point }) => { expect(point).toEqual({ x: 300, y: 60 }); },
  });
  await expect(screen.getByRole('status')).toHaveText('red');
});

test('taps the bare point on a listed control and names it', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('press the reset button under the map');
  await expect(screen.getByRole('status')).toHaveText('reset');
});

test('taps the bare point inside a full-screen control whose center is covered', async ({ agent, screen }) => {
  await screen.navigate('/popover');
  await agent.act('dismiss the calendar popover');
  await expect(screen.getByRole('status')).toHaveText('dismissed');
});

test('drags a drawn pin the tree does not list', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('drag the red pin to the middle of the map', {
    onAction: ({ from, to }) => {
      expect(from).toEqual({ x: 300, y: 60 });
      expect(to).toEqual({ x: 200, y: 100 });
    },
  });
  await expect(screen.getByRole('status')).toHaveText('moved red to 200,100');
  await screen.tapAt({ x: 200, y: 100 });
  await expect(screen.getByRole('status')).toHaveText('red');
});

test('drags between the bare points on listed controls and names them', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('drag the reset button onto the note field');
  await expect(screen.getByRole('status')).toHaveText('none');
});

test('opens a bare canvas with a screenshot already attached', async ({ agent, screen }) => {
  await screen.navigate('/canvas-bare');
  await agent.act('pick the blue pin on the bare map');
  await expect(screen.getByRole('status')).toHaveText('blue');
});

test('asks for a screenshot before tapping a point', async ({ app, agent }) => {
  await app.open();
  await agent.act('tap blind');
});

test('asks for a screenshot before typing at a point', async ({ app, agent }) => {
  await app.open();
  await agent.act('type at a point before any screenshot');
});

test('offers pixel verbs after a secret fill', async ({ app, agent, screen }) => {
  await app.open();
  await screen.getByLabel('Password').fill(credentials.user('member').password);
  await agent.act('note the page');
});

test('types, presses, and selects through points', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('write a note and pick the warm tint');
  await expect(screen.getByRole('status')).toHaveText('tint: warm');
});

test('refuses a point with nothing selectable under it', async ({ screen, agent }) => {
  await screen.navigate('/canvas');
  await agent.act('select on the map');
});

test('types into a drawn field through the keyboard', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('type hi into the drawn field and submit');
  await expect(screen.getByRole('status')).toHaveText('drawn: hi');
});

test('types into a focused drawn field with type and press without a target', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('focus the drawn field, type ok, submit');
  await expect(screen.getByRole('status')).toHaveText('drawn: ok');
});

test('types into a listed widget the engine cannot fill', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('type {message} into the pad', { params: { message: unique('yo') } });
  await expect(screen.getByRole('status')).toHaveText('pad: yo');
  await agent.act('type hi into the pad');
  await expect(screen.getByRole('status')).toHaveText('pad: yohi');
});

test('refuses focused typing when nothing editable has focus', async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.act('type blind');
});

test('stops a streak of failing point verbs', async ({ screen, agent }) => {
  await screen.navigate('/canvas');
  await agent.act('pick options off the empty map margin');
});

test('reads a repaint the tree cannot list off the screenshot', async ({ screen, agent }) => {
  await screen.navigate('/canvas');
  await agent.act('tap the map twice, then the margin once');
});
`;

function actModel(call: LoopCall) {
  const conclude = (status: 'passed' | 'failed') => [
    { toolName: 'complete_step', input: { status, summary: call.lastToolResult.slice(0, 1_500) || 'done' } },
  ];
  const calls = call.toolResults.length;
  if (call.prompt.includes('pick the red pin')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'tap_at', input: { x: 180, y: 36 } }];
    return conclude('passed');
  }
  if (call.prompt.includes('press the reset button')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'tap_at', input: { x: 30, y: 165 } }];
    return conclude('passed');
  }
  if (call.prompt.includes('dismiss the calendar popover')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'tap_at', input: { x: 60, y: 60 } }];
    return conclude('passed');
  }
  if (call.prompt.includes('drag the red pin')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'drag_at', input: { x: 180, y: 36, to_x: 120, to_y: 60 } }];
    return conclude('passed');
  }
  if (call.prompt.includes('drag the reset button onto the note field')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'drag_at', input: { x: 30, y: 165, to_x: 60, to_y: 189 } }];
    return conclude('passed');
  }
  if (call.prompt.includes('pick the blue pin on the bare map')) {
    return calls === 0 ? [{ toolName: 'tap_at', input: { x: 48, y: 84 } }] : conclude('passed');
  }
  if (call.prompt.includes('tap blind')) {
    return calls === 0 ? [{ toolName: 'tap_at', input: { x: 300, y: 60 } }] : conclude('failed');
  }
  if (call.prompt.includes('type at a point before any screenshot')) {
    return calls === 0 ? [{ toolName: 'type_at', input: { x: 60, y: 189, value: 'nope' } }] : conclude('failed');
  }
  if (call.prompt.includes('write a note')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'type_at', input: { x: 60, y: 189, value: 'hello' } }];
    if (calls === 2) return [{ toolName: 'press_at', input: { x: 60, y: 189, key: 'Enter' } }];
    if (calls === 3) return [{ toolName: 'select_at', input: { x: 60, y: 213, value: 'warm' } }];
    return conclude('passed');
  }
  if (call.prompt.includes('select on the map')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'select_at', input: { x: 30, y: 30, value: 'x' } }];
    return conclude('failed');
  }
  if (call.prompt.includes('type hi into the drawn field')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'type_at', input: { x: 120, y: 60, value: 'hi' } }];
    if (calls === 2) return [{ toolName: 'press', input: { key: 'Enter' } }];
    return conclude('passed');
  }
  if (call.prompt.includes('focus the drawn field')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'tap_at', input: { x: 120, y: 60 } }];
    if (calls === 2) return [{ toolName: 'type', input: { value: 'ok' } }];
    if (calls === 3) return [{ toolName: 'press', input: { key: 'Enter' } }];
    return conclude('passed');
  }
  if (call.prompt.includes('into the pad')) {
    const pad = /#(\S+) application "Pad"/.exec(call.prompt)?.[1] ?? 'missing';
    if (calls === 0) return call.prompt.includes('type hi into the pad')
      ? [{ toolName: 'type', input: { target: pad, value: 'hi' } }]
      : [{ toolName: 'type_param', input: { target: pad, param: '/message' } }];
    if (calls === 1) return [{ toolName: 'press', input: { target: pad, key: 'Enter' } }];
    return conclude('passed');
  }
  if (call.prompt.includes('type blind')) {
    return calls === 0 ? [{ toolName: 'type', input: { value: 'nope' } }] : conclude('failed');
  }
  if (call.prompt.includes('pick options off the empty map margin')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls <= 5) return [{ toolName: 'select_at', input: { x: 380 + calls * 20, y: 180 + calls * 10, value: 'x' } }];
    return conclude('failed');
  }
  if (call.prompt.includes('tap the map twice, then the margin once')) {
    if (calls === 0) return [{ toolName: 'screenshot', input: {} }];
    if (calls === 1) return [{ toolName: 'tap_at', input: { x: 180, y: 36 } }];
    if (calls <= 3) return [{ toolName: 'tap_at', input: { x: 60, y: 60 } }];
    if (calls === 4) return [{ toolName: 'tap_at', input: { x: 420, y: 300 } }];
    return conclude('passed');
  }
  return conclude('passed');
}

const POINT_VERBS = ['screenshot', 'tap_at', 'drag_at', 'type_at', 'press_at', 'select_at'];

aroundAll(withAcceleratedClock);

describe('agent.act pixel verbs', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    const model = installFakeLoopModel(actModel);
    const run = await runProject(
      { 'tests/pixel-tools.e2e.ts': SUITE },
      {
        appUrl: app.url,
        config: {
          tests: 'tests/**/*.e2e.ts',
          agents: { default: { model } },
          credentials: { member: { username: 'ada', password: 'hunter2-secret' } },
        },
      },
    );
    outcome = run.outcome;
    project = run.project;
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  const stepOf = (title: string) => {
    const attempt = resultByTitle(outcome, title).attempts.at(-1)!;
    const step = attempt.steps.find((candidate) => candidate.api === 'agent.act');
    if (step === undefined) throw new Error(`no agent.act step in "${title}"`);
    return step;
  };
  const turnsOf = (instruction: string) => loopCalls.filter((call) => call.prompt.includes(instruction));

  it('opens tree-first with every pixel verb on offer, and the rules say to prefer ids', () => {
    const [first] = turnsOf('pick the red pin');
    expect(first!.prompt).toMatch(/#n\d+ button "Reset"/);
    expect(first!.prompt).not.toContain('Screenshot attached');
    for (const verb of POINT_VERBS) expect(first!.toolNames).toContain(verb);
    expect(first!.system).toContain('use the point tools only for a target the screen does not list');
    expect(first!.system).toContain('take a screenshot before guessing a point');
  });

  it('attaches the screenshot to the tool result as an image, then taps the bare point it named', () => {
    expect(resultByTitle(outcome, 'taps a canvas pin the tree does not list').status).toBe('passed');
    const step = stepOf('taps a canvas pin the tree does not list');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['tapAt']);
    expect(actions[0]!.detail).toBe('tap the point (300, 60)');
    expect(step.metrics!.modelCalls).toBe(3);
    expect(step.visionInput).toBe(true);
    expect(step.visionOnly).toBeUndefined();
    expect(step.metrics!.pixelBytes).toBeGreaterThan(0);
    const [, second, third] = turnsOf('pick the red pin');
    expect(second!.lastToolResult).toContain('"type":"file"');
    expect(second!.lastToolResult).toContain('"mediaType":"image/png"');
    expect(second!.lastToolResult).toContain('Point coordinates (tap_at and the other _at verbs) are pixels of this image');
    expect(third!.lastToolResult).toContain('Tapped the point (300, 60); no listed control is there');
    expect(third!.lastToolResult).toMatch(/changed #\S+ status \\"Hit\\" text=\\"red\\"/);
    expect(third!.lastToolResult).toContain('"type":"file"');
  });

  it('taps the bare point when it lands on a listed control, naming the control', () => {
    expect(resultByTitle(outcome, 'taps the bare point on a listed control and names it').status).toBe('passed');
    const step = stepOf('taps the bare point on a listed control and names it');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['tapAt']);
    const [, , third] = turnsOf('press the reset button');
    expect(third!.lastToolResult).toMatch(/Tapped the point \(50, 275\) inside #\S+ button \\"Reset\\"/);
  });

  it('taps the bare point, not the center, of a control something else covers', () => {
    const title = 'taps the bare point inside a full-screen control whose center is covered';
    expect(resultByTitle(outcome, title).status).toBe('passed');
    const actions = stepOf(title).events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['tapAt']);
    const [, , third] = turnsOf('dismiss the calendar popover');
    expect(third!.lastToolResult).toMatch(/Tapped the point \(100, 100\) inside #\S+ button \\"Dismiss popover\\"/);
  });

  it('drags between two bare points through the engine when no listed controls hold them', () => {
    expect(resultByTitle(outcome, 'drags a drawn pin the tree does not list').status).toBe('passed');
    const step = stepOf('drags a drawn pin the tree does not list');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['dragAt']);
    expect(actions[0]!.detail).toBe('drag from the point (300, 60) to the point (200, 100)');
    const [, , third] = turnsOf('drag the red pin');
    expect(third!.lastToolResult).toContain('Dragged from the point (300, 60) to the point (200, 100); no listed control is at either end.');
    expect(third!.lastToolResult).toContain('"type":"file"');
  });

  it('drags between the bare points when they land on listed controls, naming the controls', () => {
    const title = 'drags between the bare points on listed controls and names them';
    expect(resultByTitle(outcome, title).status).toBe('passed');
    const actions = stepOf(title).events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['dragAt']);
    expect(actions[0]!.detail).toBe('drag from the point (50, 275) on button "Reset" to the point (100, 315) on textbox "Note"');
    const [, , third] = turnsOf('drag the reset button onto the note field');
    expect(third!.lastToolResult).toMatch(/Dragged from the point \(50, 275\) inside #\S+ button \\"Reset\\" to the point \(100, 315\) inside #\S+ textbox \\"Note\\"\./);
  });

  it('attaches a screenshot to the opening prompt of a screen with nothing to tap by id', () => {
    expect(resultByTitle(outcome, 'opens a bare canvas with a screenshot already attached').status).toBe('passed');
    const step = stepOf('opens a bare canvas with a screenshot already attached');
    expect(step.events.filter((event) => event.kind === 'engine').map((event) => event.name)).toEqual(['tapAt']);
    expect(step.metrics!.modelCalls).toBe(2);
    expect(step.visionInput).toBe(true);
    const [first] = turnsOf('pick the blue pin on the bare map');
    expect(first!.prompt).toContain('Screenshot attached: 768 by 432 pixels (0.6 per CSS pixel)');
    const [home] = turnsOf('tap blind');
    expect(home!.prompt).not.toContain('Screenshot attached');
  });

  it('answers a point verb before any screenshot with the line to read, spending no action', () => {
    for (const [title, verb] of [
      ['asks for a screenshot before tapping a point', 'tap_at'],
      ['asks for a screenshot before typing at a point', 'type_at'],
    ] as const) {
      const result = resultByTitle(outcome, title);
      expect(result.status).toBe('failed');
      expect(result.attempts.at(-1)!.error?.message).toContain(
        `No screenshot has been taken in this step: ${verb} coordinates are pixels of the latest screenshot`,
      );
      const step = stepOf(title);
      expect(step.events.filter((event) => event.kind === 'engine')).toHaveLength(0);
      expect(step.metrics!.actionSteps).toBe(0);
    }
  });

  it('keeps every pixel verb in the vocabulary after a secret fill', () => {
    expect(resultByTitle(outcome, 'offers pixel verbs after a secret fill').status).toBe('passed');
    const [first] = turnsOf('note the page');
    for (const verb of POINT_VERBS) expect(first!.toolNames).toContain(verb);
    expect(first!.toolNames).toContain('screenshot');
    expect(first!.toolNames).toContain('tap');
    expect(first!.toolNames).toContain('type');
  });

  it('types, presses, and selects through points, acting on the listed control by id underneath', () => {
    expect(resultByTitle(outcome, 'types, presses, and selects through points').status).toBe('passed');
    const step = stepOf('types, presses, and selects through points');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['type', 'press', 'selectOption']);
    expect(actions[0]!.detail).toBe('type "hello" into textbox "Note"');
    expect(actions[1]!.detail).toBe('press "Enter" on textbox "Note"');
    expect(actions[2]!.detail).toBe('select "warm" in combobox "Tint"');
    const [, , third, fourth, fifth] = turnsOf('write a note');
    expect(third!.lastToolResult).toMatch(/Typed into #\S+ textbox \\"Note\\", the control at \(100, 315\)\./);
    expect(fourth!.lastToolResult).toMatch(/Pressed Enter on #\S+ textbox \\"Note\\"[^,]*, the control at \(100, 315\)\./);
    expect(fifth!.lastToolResult).toMatch(/Selected \\"warm\\" in #\S+ combobox \\"Tint\\"[^,]*, the control at \(100, 355\)\./);
  });

  it('reports a point with nothing selectable under it as an action failure the model can read', () => {
    expect(resultByTitle(outcome, 'refuses a point with nothing selectable under it').status).toBe('failed');
    const [, , third] = turnsOf('select on the map');
    expect(third!.lastToolResult).toContain(
      'select_at (30, 30) failed: nothing the screen lists is at (50, 50); select_at needs a control the screen lists.',
    );
    const step = stepOf('refuses a point with nothing selectable under it');
    expect(step.events.filter((event) => event.kind === 'engine')).toHaveLength(0);
    expect(step.metrics!.actionSteps).toBe(0);
  });

  it('taps a drawn field to focus it and types through the keyboard, then presses Enter on the focused field', () => {
    expect(resultByTitle(outcome, 'types into a drawn field through the keyboard').status).toBe('passed');
    const step = stepOf('types into a drawn field through the keyboard');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['tapAt', 'typeText', 'pressKey']);
    expect(actions[1]!.detail).toBe('type "hi" into the focused field');
    expect(actions[2]!.detail).toBe('press "Enter" on the focused field');
    const [, , third, fourth] = turnsOf('type hi into the drawn field');
    expect(third!.lastToolResult).toContain('Typed into the field at (120, 60) (tapped to focus it; nothing the screen lists is at (200, 100)).');
    expect(fourth!.lastToolResult).toContain('Pressed Enter.');
  });

  it('offers type and press without a target, typing into the focused drawn field', () => {
    expect(resultByTitle(outcome, 'types into a focused drawn field with type and press without a target').status).toBe('passed');
    const step = stepOf('types into a focused drawn field with type and press without a target');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => event.name)).toEqual(['tapAt', 'typeText', 'pressKey']);
    const [first, , , fourth] = turnsOf('focus the drawn field');
    expect(first!.toolNames).toContain('type');
    expect(first!.toolNames).not.toContain('dismiss_keyboard');
    expect(fourth!.lastToolResult).toContain('Typed into the focused field.');
  });

  it('falls back to focusing an unfillable listed node and typing through the keyboard', () => {
    expect(resultByTitle(outcome, 'types into a listed widget the engine cannot fill').status).toBe('passed');
    const step = stepOf('types into a listed widget the engine cannot fill');
    const actions = step.events.filter((event) => event.kind === 'engine');
    expect(actions.map((event) => `${event.name}:${event.status}`)).toEqual(['type:failed', 'tap:passed', 'typeText:passed', 'press:passed']);
    const [, second] = turnsOf('type {message} into the pad');
    expect(second!.lastToolResult).toMatch(/#\S+ is not an input; tapped it to focus it and typed through the keyboard\./);
    expect(second!.lastToolResult).toContain(
      "The tree does not list this node's text, so an unchanged listing says nothing about the typing: verify it through the app's reaction or a screenshot.",
    );
    expect(second!.lastToolResult).not.toContain('had no visible effect');
  });

  it('refuses focused typing into nothing editable, as an action failure the model reads', () => {
    expect(resultByTitle(outcome, 'refuses focused typing when nothing editable has focus').status).toBe('failed');
    const step = stepOf('refuses focused typing when nothing editable has focus');
    expect(step.events.filter((event) => event.kind === 'engine' && event.status === 'passed')).toHaveLength(0);
    const [, second] = turnsOf('type blind');
    expect(second!.lastToolResult).toContain('nothing that takes keystrokes has focus: the typed text would reach no field');
  });

  it('counts failing point verbs toward the failure streak: a warning at three, a forced verdict at five', () => {
    expect(resultByTitle(outcome, 'stops a streak of failing point verbs').status).toBe('failed');
    const step = stepOf('stops a streak of failing point verbs');
    expect(step.metrics!.modelCalls).toBeLessThanOrEqual(8);
    const turns = turnsOf('pick options off the empty map margin');
    expect(turns[2]!.lastToolResult).toContain('select_at (400, 190) failed: nothing the screen lists is at');
    expect(turns[2]!.lastToolResult).toContain('"type":"file"');
    expect(turns.some((turn) => turn.lastPrompt.includes('the last 3 actions failed in a row'))).toBe(true);
    const last = turns.at(-1)!;
    expect(last.toolNames).toEqual(['complete_step']);
    expect(last.lastPrompt).toContain('Loop guard: the last 5 actions failed in a row');
  });

  it('reports a moved screenshot under an unchanged listing, and blames the control only when the image stood still too', () => {
    expect(resultByTitle(outcome, 'reads a repaint the tree cannot list off the screenshot').status).toBe('passed');
    const turns = turnsOf('tap the map twice, then the margin once');
    expect(turns[3]!.lastToolResult).toMatch(/changed #\S+ status \\"Hit\\" text=\\"miss at 100,100\\"/);
    expect(turns[4]!.lastToolResult).toContain('listed nodes unchanged; the screenshot changed');
    expect(turns[4]!.lastToolResult).not.toContain('had no visible effect');
    expect(turns[4]!.lastToolResult).toContain('"type":"file"');
    expect(turns[5]!.lastToolResult).toContain('had no visible effect');
    expect(turns[5]!.lastToolResult).not.toContain('the screenshot changed');
    expect(turns[5]!.lastToolResult).toContain('"type":"file"');
  });
});

const racer: StepExecutor = {
  name: 'racer',
  version: '1',
  async runStep(context) {
    const observation = await context.observe();
    const reset = /#(\S+) button "Reset"/.exec(observation.text)?.[1];
    if (reset === undefined) return { status: 'failed', summary: 'no reset button on screen' };
    const [point] = await Promise.all([context.actions.tapAt({ x: 300, y: 60 }), context.actions.tap({ id: reset })]);
    return { status: point.target === undefined ? 'passed' : 'failed', summary: point.summary };
  },
};

describe('actions.tapAt from a custom executor', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    const run = await runProject(
      {
        'tests/race.e2e.ts': `import { test, expect } from 'e2e';

test('a point tap issued alongside a node tap lands first', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  await agent.act('pick the red pin, then reset');
  await expect(screen.getByRole('status')).toHaveText('reset');
});
`,
      },
      {
        appUrl: app.url,
        config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: racer } } },
      },
    );
    outcome = run.outcome;
    project = run.project;
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('runs the hit test and the tap in call order, and reports a bare point as such', () => {
    const result = resultByTitle(outcome, 'a point tap issued alongside a node tap lands first');
    expect(result.status).toBe('passed');
    const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
    const actions = step.events.filter((event) => event.kind === 'engine').map((event) => event.name);
    expect(actions).toEqual(['tapAt', 'tap']);
    expect(step.metrics!.modelCalls).toBe(0);
    expect(step.model).toBeUndefined();
  });
});

describe('actions.tapAt on an engine that taps listed nodes only', () => {
  const performed: string[] = [];
  let summary: string | undefined;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
    const engine = defineEngine({
      name: 'node-taps-only', version: '1', platform: 'fixture', appIdentity: () => 'node-taps-only',
      start: startWith({ actions: { kinds: ['tap'] }, perform: async (ref: NodeRef) => { performed.push(ref.id); }, observe: async () => ({
        root: {
          ref: { id: 'root', revision: '' },
          rect: rect(0, 0, 1280, 720),
          children: [
            { ref: { id: 'dismiss', revision: '' }, role: 'button', name: 'Dismiss popover', rect: rect(0, 0, 1280, 720) },
            {
              ref: { id: 'dialog', revision: '' },
              role: 'dialog',
              name: 'Calendar',
              rect: rect(540, 260, 200, 200),
              children: [{ ref: { id: 'day', revision: '' }, role: 'button', name: '15', rect: rect(540, 260, 200, 200) }],
            },
          ],
        },
        viewport: { width: 1280, height: 720 },
      }) }),
    });
    const executor: StepExecutor = {
      name: 'outside-tapper',
      version: '1',
      async runStep(context) {
        await context.observe();
        ({ summary } = await context.actions.tapAt({ x: 100, y: 100 }));
        return { status: 'passed', summary };
      },
    };
    const run = await runProject(
      {
        'tests/outside.e2e.ts': `import { test, expect } from 'e2e';
test('taps outside the popover', async ({ agent }) => {
  await agent.act('dismiss the calendar popover', {
    onAction: (event) => { expect(event).not.toHaveProperty('point'); },
  });
});
`,
      },
      {
        appUrl: 'https://fixture.test',
        config: { tests: 'tests/**/*.e2e.ts', cache: 'off', targets: [{ name: 'fixture', engine }], agents: { default: { executor } } },
      },
    );
    outcome = run.outcome;
    project = run.project;
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('taps the covered control by id and says so', () => {
    const result = resultByTitle(outcome, 'taps outside the popover');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    expect(performed).toEqual(['dismiss']);
    expect(summary).toMatch(/^Tapped #\S+ button "Dismiss popover", the control at \(100, 100\)\.$/);
  });
});

describe('actions.dragAt on an engine that drags listed nodes only', () => {
  const performed: string[] = [];
  let summary: string | undefined;
  let refused: string | undefined;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
    const engine = defineEngine({
      name: 'node-drags-only', version: '1', platform: 'fixture', appIdentity: () => 'node-drags-only',
      start: startWith({ actions: { kinds: ['dragTo'] }, perform: async (ref: NodeRef, action: LocatorAction) => { performed.push(action.kind === 'dragTo' ? `${ref.id} onto ${action.target.id}` : ref.id); }, observe: async () => ({
        root: {
          ref: { id: 'root', revision: '' },
          rect: rect(0, 0, 1280, 720),
          children: [
            { ref: { id: 'card', revision: '' }, role: 'button', name: 'Card', rect: rect(100, 100, 200, 100) },
            { ref: { id: 'done', revision: '' }, role: 'button', name: 'Done', rect: rect(600, 100, 200, 100) },
          ],
        },
        viewport: { width: 1280, height: 720 },
      }) }),
    });
    const executor: StepExecutor = {
      name: 'card-dragger',
      version: '1',
      async runStep(context) {
        await context.observe();
        ({ summary } = await context.actions.dragAt({ x: 150, y: 150 }, { x: 700, y: 150 }));
        try {
          await context.actions.dragAt({ x: 120, y: 120 }, { x: 280, y: 180 });
        } catch (error) {
          refused = (error as { code?: string }).code;
        }
        return { status: 'passed', summary };
      },
    };
    const run = await runProject(
      {
        'tests/board.e2e.ts': `import { test, expect } from 'e2e';
test('moves the card to done', async ({ agent }) => {
  await agent.act('move the card to done', {
    onAction: (event) => {
      expect(event).not.toHaveProperty('from');
      expect(event).not.toHaveProperty('to');
    },
  });
});
`,
      },
      {
        appUrl: 'https://fixture.test',
        config: { tests: 'tests/**/*.e2e.ts', cache: 'off', targets: [{ name: 'fixture', engine }], agents: { default: { executor } } },
      },
    );
    outcome = run.outcome;
    project = run.project;
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('joins the two controls by id and says so, and refuses a drag inside one control', () => {
    const result = resultByTitle(outcome, 'moves the card to done');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    expect(performed).toEqual(['card onto done']);
    expect(summary).toMatch(/^Dragged #\S+ button "Card", the control at \(150, 150\), onto #\S+ button "Done", the control at \(700, 150\)\.$/);
    expect(refused).toBe('UNSUPPORTED_CAPABILITY');
  });
});
