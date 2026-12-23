import type { ExecutorActions } from '@e2e-dev/core/lib/agent/executor';
import type { ObservedScreen, ReplayHost } from '@e2e-dev/core/lib/agent/replay';
import type { SettleMode } from '@e2e-dev/core/lib/agent/settle-policy';
import type { ActionTrace, RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { redactedNodes } from './redacted.ts';

export const upgrade: SemanticNode = { ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Upgrade' };
export const email: SemanticNode = { ref: { id: 'n2', revision: 'r1' }, role: 'textbox', name: 'Email' };

export function trace(actions: RecordedAction[]): ActionTrace {
  return { actions, executor: { name: 'test' }, summary: 'done', verify: [{ text: 'Saved', check: 'visible' }] };
}

export const VIEWPORT = { width: 1280, height: 720 };

export type TestHost = ReplayHost & {
  calls: string[];
  observations: number;
  looks: SettleMode[];
  capture: () => Promise<ObservedScreen>;
};

export function makeHost(options: {
  nodes?: SemanticNode[];
  viewport?: { width: number; height: number };
  onAction?: (name: string, detail: unknown) => void | Promise<void>;
  remainingMs?: number;
}): TestHost {
  const calls: string[] = [];
  const act = (name: string, detail?: unknown) => {
    calls.push(name);
    return Promise.resolve(options.onAction?.(name, detail)).then(() => undefined);
  };
  const actions: ExecutorActions = {
    tap: (t) => act('tap', t),
    doubleTap: (t) => act('doubleTap', t),
    longPress: (t) => act('longPress', t),
    secondaryTap: (t) => act('secondaryTap', t),
    hover: (t) => act('hover', t),
    type: (t, value) => act('type', { t, value }),
    typeParam: async (t, path) => {
      await act('typeParam', { t, path });
      return 'filled';
    },
    typeSecret: (t, name) => act('typeSecret', { t, name }),
    press: (t, key) => act('press', { t, key }),
    select: (t, value) => act('select', { t, value }),
    check: (t, checked) => act('check', { t, checked }),
    drag: (source, destination) => act('drag', { source, destination }),
    scrollTo: (t) => act('scrollTo', t),
    scrollUntil: (text, direction, list) => act('scrollUntil', { text, direction, list }),
    upload: (t, paths) => act('upload', { t, paths }),
    scroll: (direction, t) => act('scroll', { direction, t }),
    navigate: (url) => act('navigate', url),
    back: () => act('back'),
    resize: (size) => act('resize', size),
    switchTab: (tab) => act('switchTab', tab),
    closeTab: (tab) => act('closeTab', tab),
    tapAt: async (point) => {
      await act('tapAt', point);
      return { point, summary: 'scripted' };
    },
    hoverAt: async (point) => {
      await act('hoverAt', point);
      return { point, summary: 'scripted' };
    },
    dragAt: async (from, to) => {
      await act('dragAt', { from, to });
      return { from, to, summary: 'scripted' };
    },
    swipeAt: async (from, to) => {
      await act('swipeAt', { from, to });
      return { from, to, summary: 'scripted' };
    },
    hitTest: (point) => Promise.resolve({ point, summary: 'scripted' }),
    typeText: (value, typing) => act('typeText', { value, replace: typing?.replace === true }),
    pressKey: (key) => act('pressKey', key),
    dismissKeyboard: () => act('dismissKeyboard'),
  };
  const host: TestHost = {
    calls,
    traceEligible: true,
    observations: 0,
    looks: [],
    observe: (mode) => {
      host.looks.push(mode);
      return host.capture();
    },
    capture: async () => {
      host.observations += 1;
      return screen(options.nodes ?? [upgrade, email], options.viewport);
    },
    settle: async (mode) => {
      await host.observe(mode);
    },
    actions,
    callTool: async () => ({ status: 'failed', why: 'no project tools' }),
    commitReplayedTool: () => undefined,
    signal: new AbortController().signal,
    remainingMs: () => options.remainingMs ?? 60_000,
  };
  return host;
}

export function screen(nodes: readonly SemanticNode[], viewport = VIEWPORT) {
  return { kind: 'semantic' as const, nodes: redactedNodes(nodes), viewport };
}
