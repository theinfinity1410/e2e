export const READ_ONLY_GRAMMAR = {
  observe: [],
  screenshot: [],
  scroll: ['scroll', 'scrollUntil'],
  scroll_to: ['scrollIntoView'],
} as const;

export const GRAMMAR_ACTION_NAMES = [
  'back',
  'check',
  'closeTab',
  'dismissKeyboard',
  'doubleTap',
  'dragAt',
  'dragTo',
  'hover',
  'hoverAt',
  'longPress',
  'navigate',
  'press',
  'pressKey',
  'resize',
  'scroll',
  'scrollIntoView',
  'scrollUntil',
  'secondaryTap',
  'selectOption',
  'setInputFiles',
  'swipeAt',
  'switchTab',
  'tap',
  'tapAt',
  'type',
  'typeSecret',
  'typeText',
  'uncheck',
] as const;

export type GrammarActionName = (typeof GRAMMAR_ACTION_NAMES)[number];

export const PROJECT_TOOL_EVENT_PREFIX = 'tool:';

export const MCP_SESSION_SURFACE = 'an e2e mcp session';

export const HARNESS_TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ['complete_step', 'every agent step'],
  ['locate', MCP_SESSION_SURFACE],
  ['run_code', MCP_SESSION_SURFACE],
  ['test_lines', MCP_SESSION_SURFACE],
  ['start_recording', MCP_SESSION_SURFACE],
  ['stop_recording', MCP_SESSION_SURFACE],
  ['report_finding', 'e2e explore'],
]);

export const RECORDED_BY_HARNESS = Symbol.for('e2e.recorded-by-harness.v1');

export const GRAMMAR_TOOL_NAMES: ReadonlySet<string> = new Set([
  'observe',
  'tap',
  'double_tap',
  'long_press',
  'right_click',
  'hover',
  'type',
  'type_param',
  'type_secret',
  'press',
  'select',
  'check',
  'scroll',
  'scroll_to',
  'drag',
  'upload',
  'navigate',
  'back',
  'resize_viewport',
  'switch_tab',
  'close_tab',
  'screenshot',
  'tap_at',
  'hover_at',
  'drag_at',
  'swipe_at',
  'type_at',
  'press_at',
  'select_at',
  'dismiss_keyboard',
]);
