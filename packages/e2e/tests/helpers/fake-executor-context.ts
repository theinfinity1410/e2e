import type { ExecutorActions, ExecutorStep, ExecutorVerb, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

export interface FakeExecutorContext {
  readonly context: StepExecutorContext;
  readonly dispatched: string[];
}

export interface FakeExecutorContextOptions {
  readonly verbs?: readonly ExecutorVerb[];
  readonly tapModifiers?: boolean;
  readonly secrets?: ExecutorStep['secrets'];
}

export function wholeVocabularyContexts(): readonly StepExecutorContext[] {
  const whole = fakeExecutorContext().context;
  const verbs = [...whole.target.verbs].filter((verb) => verb !== 'dragAt');
  return [fakeExecutorContext({ verbs }).context, whole];
}

export function fakeExecutorContext(options: FakeExecutorContextOptions = {}): FakeExecutorContext {
  const dispatched: string[] = [];
  const refuse = (name: string) => async (): Promise<never> => {
    dispatched.push(name);
    throw new Error(`${name} must not run in this test`);
  };
  const actions: ExecutorActions = {
    tap: refuse('tap'),
    doubleTap: refuse('doubleTap'),
    longPress: refuse('longPress'),
    secondaryTap: refuse('secondaryTap'),
    hover: refuse('hover'),
    type: refuse('type'),
    typeParam: refuse('typeParam'),
    typeSecret: refuse('typeSecret'),
    press: refuse('press'),
    select: refuse('select'),
    check: refuse('check'),
    drag: refuse('drag'),
    scrollTo: refuse('scrollTo'),
    scrollUntil: refuse('scrollUntil'),
    upload: refuse('upload'),
    scroll: refuse('scroll'),
    navigate: refuse('navigate'),
    back: refuse('back'),
    resize: refuse('resize'),
    switchTab: refuse('switchTab'),
    closeTab: refuse('closeTab'),
    tapAt: refuse('tapAt'),
    hoverAt: refuse('hoverAt'),
    dragAt: refuse('dragAt'),
    swipeAt: refuse('swipeAt'),
    typeText: refuse('typeText'),
    pressKey: refuse('pressKey'),
    dismissKeyboard: refuse('dismissKeyboard'),
    hitTest: refuse('hitTest'),
  };
  const signal = new AbortController().signal;
  const context: StepExecutorContext = {
    step: {
      kind: 'act',
      index: 0,
      instruction: 'exercise the vocabulary',
      params: undefined,
      secrets: options.secrets ?? [{ name: 'admin', purpose: 'password' }],
    },
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: [], index: 0, signal, memory: new Map() },
    target: { name: 'web', platform: 'web', verbs: new Set(options.verbs ?? Object.keys(actions).filter((key): key is ExecutorVerb => key !== 'typeParam')), tapModifiers: options.tapModifiers ?? false },
    signal,
    model: undefined,
    providerOptions: undefined,
    ledger: '',
    agentContext: undefined,
    budgets: {
      maxActions: 25,
      maxModelCalls: 25,
      actionsUsed: () => 0,
      remainingMs: () => 60_000,
      recordModelCall: () => undefined,
      runTool: (_call, body) => body(),
    },
    observe: refuse('observe'),
    actions,
    attachTranscript: () => undefined,
    attachTurns: () => undefined,
    attachScreenshot: async () => 'screenshot',
  };
  return { context, dispatched };
}
