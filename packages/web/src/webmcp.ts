import type { JsonValue } from '@e2e-dev/core';
import { EngineError, isTimeoutReason, TestError, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import { snapshotArgument } from './evaluation.ts';
import { isClassified } from './support.ts';

/** A tool a page registered through WebMCP, as the page describes it. */
export interface WebMcpTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the tool's input, when the page gave one. */
  readonly inputSchema?: JsonValue;
  /** Hints the page gives about the tool. */
  readonly annotations?: {
    /** The tool changes no state. */
    readonly readOnly?: boolean;
    /** The tool's output may carry third-party content. */
    readonly untrustedContent?: boolean;
    /** The tool takes a consequential action, such as placing an order. */
    readonly consequential?: boolean;
  };
}

/** `screen.webMcp`. */
export interface WebMcp {
  /**
   * Returns the tools the page has registered now. A listing cut off by the
   * page loading another document on its own is read again once that
   * document has loaded.
   */
  listTools(): Promise<readonly WebMcpTool[]>;
  /**
   * Calls one tool with `input`, a JSON object (an empty one when left out or
   * `null`), and resolves with what its `execute` resolved to, usually an object with a
   * `content` array; a result with `isError: true` comes back as it is,
   * and a tool that resolves with nothing gives `null`.
   * Rejects with `ACTION_FAILED` when the page registers no tool of that
   * name, naming the ones it does, when the tool throws or resolves with
   * something JSON cannot hold, and when the call ends before the tool
   * answers, because the tool navigated the page or the time ran out; the
   * tool may have run then.
   */
  callTool(name: string, input?: { readonly [key: string]: JsonValue } | null): Promise<JsonValue>;
}

export const WEBMCP_LAUNCH_ARG = '--enable-features=WebMCP';

interface PageTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly untrustedContentHint?: boolean; readonly consequentialHint?: boolean };
}

interface PageModelContext {
  getTools?(): Promise<readonly PageTool[]>;
  invokeTool?(name: string, input: unknown): Promise<unknown>;
  executeTool?(tool: PageTool, input: unknown): Promise<unknown>;
}

export interface PageCall {
  readonly name: string;
  readonly input: unknown;
}

type PageOutcome = { readonly threw: string } | { readonly unserializable: string } | { readonly text: string };

type PageAnswer =
  | { readonly state: 'absent' | 'insecure' }
  | { readonly state: 'ready'; readonly tools: readonly WebMcpTool[]; readonly outcome?: PageOutcome };

export type ReadyAnswer = Extract<PageAnswer, { state: 'ready' }>;

export interface WebMcpTab {
  list(label: string): Promise<ReadyAnswer>;
  call(label: string, call: PageCall): Promise<ReadyAnswer>;
}

export interface WebMcpHost {
  run<T>(call: EngineCall, label: string, work: (tab: WebMcpTab, operation: EngineCall) => Promise<T>, translate: (cause: unknown, label: string) => Error): Promise<T>;
  translate(cause: unknown, label: string): Error;
  isNavigationRace(cause: unknown): boolean;
}

export async function askModelContext(call: PageCall | null): Promise<PageAnswer> {
  const holders: readonly object[] = [document, navigator];
  let modelContext: PageModelContext | undefined;
  for (const holder of holders) {
    if (modelContext === undefined && 'modelContext' in holder && holder.modelContext != null) modelContext = holder.modelContext;
  }
  const context = modelContext;
  if (context?.getTools === undefined || (context.invokeTool === undefined && context.executeTool === undefined)) {
    return { state: isSecureContext ? 'absent' : 'insecure' };
  }
  const own = (await context.getTools()).filter((tool) => {
    if ('source' in tool) return tool.source === window;
    return !('window' in tool) || tool.window === window;
  });
  const tools = own.map((tool): WebMcpTool => {
    let inputSchema: unknown;
    try {
      inputSchema = JSON.parse(typeof tool.inputSchema === 'string' ? tool.inputSchema : JSON.stringify(tool.inputSchema));
    } catch {
      inputSchema = undefined;
    }
    const annotations = {
      ...(tool.annotations?.readOnlyHint === true ? { readOnly: true } : {}),
      ...(tool.annotations?.untrustedContentHint === true ? { untrustedContent: true } : {}),
      ...(tool.annotations?.consequentialHint === true ? { consequential: true } : {}),
    };
    return {
      name: tool.name,
      description: tool.description ?? '',
      ...(inputSchema === undefined || inputSchema === null ? {} : { inputSchema: inputSchema as JsonValue }),
      ...(Object.keys(annotations).length === 0 ? {} : { annotations }),
    };
  });
  const tool = call === null ? undefined : own.find((candidate) => candidate.name === call.name);
  if (call === null || tool === undefined) return { state: 'ready', tools };
  const messageOf = (cause: unknown): string => {
    try {
      return String(cause instanceof Error ? cause.message : cause);
    } catch {
      return 'the tool threw a value that has no text';
    }
  };
  const textOf = (value: unknown): string => {
    if (typeof value === 'function' || typeof value === 'symbol') return 'undefined';
    if (typeof value !== 'object' || value === null) return String(value);
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : 'undefined';
  };
  let resolved: unknown;
  let text: string | undefined;
  try {
    if (context.invokeTool !== undefined) {
      resolved = await context.invokeTool(call.name, call.input);
    } else {
      try {
        resolved = await context.executeTool?.(tool, call.input);
      } catch (cause) {
        if (!messageOf(cause).includes('Failed to parse input')) throw cause;
        resolved = await context.executeTool?.(tool, JSON.stringify(call.input));
      }
      if (typeof resolved === 'string') text = resolved;
    }
  } catch (cause) {
    return { state: 'ready', tools, outcome: { threw: messageOf(cause) } };
  }
  try {
    return { state: 'ready', tools, outcome: { text: text ?? textOf(resolved) } };
  } catch (cause) {
    return { state: 'ready', tools, outcome: { unserializable: messageOf(cause) } };
  }
}

export function webMcpAnswer(answer: PageAnswer, label: string): ReadyAnswer {
  if (answer.state === 'ready') return answer;
  if (answer.state === 'insecure') {
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `${label}: this page has no WebMCP because it is not a secure context; serve it on https: or localhost`,
      { retryable: false },
    );
  }
  throw new EngineError(
    'UNSUPPORTED_CAPABILITY',
    `${label}: this browser runs without WebMCP; set web({ webMcp: true }), or start a browser the engine attaches to with ${WEBMCP_LAUNCH_ARG}`,
    { retryable: false },
  );
}

function missingTool(label: string, name: string, tools: readonly WebMcpTool[]): TestError {
  const available = tools.length === 0 ? 'The page registers no WebMCP tools.' : `Available tools: ${tools.map((tool) => tool.name).join(', ')}.`;
  return new TestError('ACTION_FAILED', `${label}: No WebMCP tool named ${JSON.stringify(name)}. ${available}`);
}

function translateUnanswered(host: WebMcpHost, cause: unknown, label: string, tool: string): Error {
  const unanswered = (text: string): EngineError => new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: ${text}`, { retryable: false, cause });
  if (isTimeoutReason(cause)) return unanswered(`the tool ${JSON.stringify(tool)} did not answer in time; it may have run`);
  if (!isClassified(cause) && host.isNavigationRace(cause)) return unanswered(`the page navigated before the tool ${JSON.stringify(tool)} answered; the tool may have run`);
  return host.translate(cause, label);
}

function resultOf(text: string): JsonValue {
  if (text === 'undefined') return null;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- JSON.parse returns a JsonValue by definition when it does not throw
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

export function webMcpOf(step: EngineStepFactory, host: WebMcpHost): WebMcp {
  return {
    listTools: step({ name: 'screen.webMcp.listTools' }, async (operationCall) => {
      const label = 'screen.webMcp.listTools';
      const answer = await host.run(operationCall, label, (tab) => tab.list(label), (cause, operationLabel) => host.translate(cause, operationLabel));
      return answer.tools;
    }),
    callTool: step({ name: 'screen.webMcp.callTool', label: (name) => String(name as unknown) }, async (operationCall, name: string, given?: { readonly [key: string]: JsonValue } | null) => {
      const label = 'screen.webMcp.callTool';
      if (typeof name !== 'string' || name === '') {
        throw new TestError('INVALID_ARGUMENT', `${label}: name must be a non-empty string`);
      }
      const input = snapshotArgument(given, `${label} input`);
      if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
        throw new TestError('INVALID_ARGUMENT', `${label}: input must be an object, got ${Array.isArray(input) ? 'an array' : `a ${typeof input}`}`);
      }
      const call: PageCall = { name, input: input ?? {} };
      let called = false;
      const answer = await host.run(
        operationCall,
        label,
        async (tab, operation) => {
          const listed = await tab.list(label);
          if (!listed.tools.some((tool) => tool.name === name)) throw missingTool(label, name, listed.tools);
          operation.signal.throwIfAborted();
          called = true;
          return tab.call(label, call);
        },
        (cause, operationLabel) => (called ? translateUnanswered(host, cause, operationLabel, name) : host.translate(cause, operationLabel)),
      );
      if (answer.outcome === undefined) throw missingTool(label, name, answer.tools);
      if ('threw' in answer.outcome) throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} failed: ${answer.outcome.threw}`);
      if ('unserializable' in answer.outcome) {
        throw new TestError('ACTION_FAILED', `${label}: the tool ${JSON.stringify(name)} ran, and its result has no JSON form: ${answer.outcome.unserializable}`);
      }
      return resultOf(answer.outcome.text);
    }),
  };
}
