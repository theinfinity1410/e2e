import type { AgentError, ExecutorExtension, StepExecutorContext, StepVerdict } from 'e2e';
import { createGrammarTools, createProjectTools, createVerdictTool, isRuntimeHardStop, redactSecrets, redactStepText, type ScreenOutput, type VerdictTool } from 'e2e/agent';
import { ConfigurationError } from 'e2e/engine';
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServedTool, ToolResult } from './mcp.ts';
import { encodeImage, message } from './turns.ts';

interface SdkTool {
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly execute?: (input: unknown, options: { toolCallId: string; messages: [] }) => unknown;
  readonly toModelOutput?: (options: { toolCallId: string; input: unknown; output: unknown }) => unknown;
}
type SdkTools = Readonly<Record<string, SdkTool>>;

export type ExtraTools = NonNullable<ExecutorExtension['tools']>;

export interface ActiveStep {
  readonly ctx: StepExecutorContext;
  readonly conclusion: VerdictTool;
  halted: AgentError | undefined;
  denied: string | undefined;
  readonly calls: string[];
  readonly tools: SdkTools;
}

export function activeStep(ctx: StepExecutorContext, extra: ExtraTools): ActiveStep {
  const active: ActiveStep = {
    ctx,
    conclusion: createVerdictTool(ctx.step.kind, { checks: ctx.recordChecks ?? false }),
    halted: undefined,
    denied: undefined,
    calls: [],
    tools: {
      ...(createProjectTools(ctx, guardedExtra(extra, guard)) as SdkTools),
      ...(createGrammarTools(ctx, { guard }) as SdkTools),
    },
  };
  function guard<T>(body: () => Promise<T>): Promise<T | string> {
    return stopped(active) ? Promise.resolve(STEP_ENDED) : body();
  }
  return active;
}

function guardedExtra(extra: ExtraTools, guard: (body: () => Promise<unknown>) => Promise<unknown>): ExtraTools {
  return Object.fromEntries(
    Object.entries(extra).map(([name, defined]) => {
      const tool = defined.tool as SdkTool;
      const execute: SdkTool['execute'] = (input, options) => guard(async () => tool.execute?.(input, options));
      return [name, { ...defined, tool: { ...tool, execute } }];
    }),
  );
}

export function verdictOf(active: ActiveStep): StepVerdict | undefined {
  return active.conclusion.verdict();
}

export interface StepSlot {
  active: ActiveStep | undefined;
  halt(): void;
}

function stopped(active: ActiveStep): boolean {
  return active.conclusion.concluded() || active.halted !== undefined || active.denied !== undefined;
}

const STEP_ENDED = 'The step has ended. Wait for the next instruction.';

async function run(tools: SdkTools, name: string, input: unknown): Promise<unknown> {
  const tool = tools[name];
  if (tool?.execute === undefined) throw new Error(unavailable(name));
  return tool.execute(input, { toolCallId: name, messages: [] });
}

async function runAction(tools: SdkTools, name: string, input: unknown): Promise<ScreenOutput> {
  return (await run(tools, name, input)) as ScreenOutput;
}

export async function openingScreen(active: ActiveStep): Promise<string> {
  const output = await runAction(active.tools, 'observe', {});
  return typeof output === 'string' ? output : output.text;
}

export function missingTools(active: ActiveStep, listed: readonly ServedTool[]): string[] {
  return listed.filter((tool) => tool.name !== 'complete_step' && active.tools[tool.name] === undefined).map((tool) => `${tool.name} (${unavailable(tool.name)})`);
}

export function stepTools(slot: StepSlot, first: StepExecutorContext, extra: ExtraTools): ServedTool[] {
  const current = (name: string): ActiveStep => {
    const active = slot.active;
    if (active === undefined || stopped(active)) {
      throw new Error('No step is active. Wait for the next instruction.');
    }
    active.calls.push(name);
    return active;
  };
  const guarded = async (name: string, body: (active: ActiveStep) => Promise<ToolResult>): Promise<ToolResult> => {
    let active: ActiveStep | undefined;
    try {
      active = current(name);
      return await body(active);
    } catch (error) {
      if (active !== undefined && isRuntimeHardStop(error)) {
        active.halted = error;
        slot.halt();
        return { text: `The step has ended (${error.code}). Stop and wait for the next instruction.`, isError: true };
      }
      const said = active === undefined ? redactSecrets(message(error)) : redactStepText(active.ctx, message(error));
      return { text: `${name} failed: ${said.split('\n')[0] ?? ''}`, isError: true };
    }
  };
  const serve = (name: string, tool: SdkTool, readOnly: boolean, answer: (active: ActiveStep, args: unknown) => Promise<ToolResult>): ServedTool => ({
    name,
    get description() {
      const described = name === 'type_secret' ? TYPE_SECRET : (tool.description ?? name);
      return typeof described === 'string' ? redactStepText(first, described) : described;
    },
    inputSchema: listedSchema(tool.inputSchema, (text) => redactStepText(first, text)),
    readOnly,
    openWorld: true,
    run: (args) =>
      guarded(name, async (active) => {
        if (!readOnly && active.ctx.step.kind === 'assert') {
          throw new Error('this step is an assertion: read the screen and conclude, do not change it');
        }
        if (!readOnly && active.ctx.verifyOnly === true) {
          throw new Error('this step only verifies what already ran: read the screen and conclude, do not change it');
        }
        // A session lists the tools of earlier steps of its attempt too: one this step does not offer runs none of its code, its schema's included.
        if (active.tools[name] === undefined) throw new Error(unavailable(name));
        return answer(active, await validated(tool.inputSchema, args));
      }),
  });
  const widest = widestStep(first);
  const assertionContext = Object.create(first, { step: { value: { ...first.step, kind: 'assert' } }, verifyOnly: { value: false } }) as StepExecutorContext;
  const readOnlyTools = createGrammarTools(assertionContext);
  const actions = createGrammarTools(widest) as SdkTools;
  const tools = Object.entries(actions).map(([name, tool]) =>
    serve(name, tool, Object.hasOwn(readOnlyTools, name), async (active, args) => screen(await runAction(active.tools, name, args))),
  );
  const offered = createProjectTools(widest, extra) as SdkTools;
  for (const [name, defined] of Object.entries(extra)) {
    const tool = offered[name];
    if (tool === undefined) continue;
    if (Object.hasOwn(actions, name) || name === 'complete_step') {
      throw new ConfigurationError('INVALID_CONFIG', `the ${name} tool name is reserved for the agent's own tools`);
    }
    const unlisted = unlistable(name, tool.inputSchema);
    if (unlisted !== undefined) throw new ConfigurationError('INVALID_CONFIG', `the ${name} tool cannot be listed to an ACP agent: ${unlisted}`);
    tools.push(serve(name, tool, !defined.annotations.mutates, async (active, input) => projectResult(active, name, input, await run(active.tools, name, input))));
  }
  // Listed with verify, which any later step of the session may record; a step that records nothing ignores it.
  const conclusion = createVerdictTool('act', { checks: true }).tool as SdkTool;
  tools.push({
    name: 'complete_step',
    get description() {
      return redactStepText(first, conclusion.description ?? 'complete_step');
    },
    inputSchema: listedSchema(conclusion.inputSchema, (text) => redactStepText(first, text)),
    readOnly: true,
    openWorld: false,
    run: (args) =>
      guarded('complete_step', async (active) => {
        const answer = await runAction({ complete_step: active.conclusion.tool as SdkTool }, 'complete_step', await validated(conclusion.inputSchema, args));
        const text = typeof answer === 'string' ? answer : answer.text;
        return { text: active.conclusion.concluded() ? `${text} Wait for the next instruction.` : text };
      }),
  });
  return tools;
}

const TYPE_SECRET =
  'Fill one declared secret into an input by its name; the plaintext never passes through you. A password fills only a password field; a generic-secret fills any editable input. The step message lists the secrets it declares.';

/**
 * The first step as the one with the most tools any step of the attempt can
 * get: an action, with a secret, since `type_secret` is built only for a step
 * that declares one, and neither verifying only nor recording nothing. A
 * call of a tool the active step lacks says why.
 */
function widestStep(first: StepExecutorContext): StepExecutorContext {
  return Object.create(first, {
    step: { value: { ...first.step, kind: 'act', secrets: [{ name: 'secret', purpose: 'password' }] } },
    verifyOnly: { value: false },
  }) as StepExecutorContext;
}

function unavailable(name: string): string {
  if (name === 'type_secret') return 'this step declares no secrets';
  return `${name} is not available in this step`;
}

function screen(output: ScreenOutput): ToolResult {
  return typeof output === 'string' ? { text: output } : { text: output.text, image: encodeImage(output.pixels) };
}

function plain(output: unknown): ToolResult {
  return { text: typeof output === 'string' ? output : (JSON.stringify(output) ?? '') };
}

async function projectResult(active: ActiveStep, name: string, input: unknown, output: unknown): Promise<ToolResult> {
  const render = active.tools[name]?.toModelOutput;
  if (render === undefined) return plain(output);
  const result = modelOutput(await render({ toolCallId: 'e2e', input, output }));
  return { ...result, text: redactStepText(active.ctx, result.text) };
}

function modelOutput(output: unknown): ToolResult {
  const { type, value, reason } = output as { readonly type?: string; readonly value?: unknown; readonly reason?: unknown };
  if (type === 'text' || type === 'error-text') return { text: String(value), isError: type === 'error-text' };
  if (type === 'json' || type === 'error-json') return { text: JSON.stringify(value) ?? '', isError: type === 'error-json' };
  if (type === 'execution-denied') return { text: typeof reason === 'string' ? reason : 'The tool refused this call.', isError: true };
  if (type !== 'content' || !Array.isArray(value)) return plain(output);
  const texts: string[] = [];
  let image: ToolResult['image'];
  for (const part of value as readonly Record<string, unknown>[]) {
    if (part['type'] === 'text' && typeof part['text'] === 'string') texts.push(part['text']);
    else if (image === undefined) image = imageOf(part);
  }
  return { text: texts.join('\n'), ...(image === undefined ? {} : { image }) };
}

function imageOf(part: Readonly<Record<string, unknown>>): ToolResult['image'] {
  const mediaType = part['mediaType'];
  if (typeof mediaType !== 'string' || !mediaType.startsWith('image/')) return undefined;
  const file = part['data'] as { readonly type?: unknown; readonly data?: unknown } | string | undefined;
  if (typeof file === 'string') return { data: file, mimeType: mediaType };
  if (file?.type !== 'data') return undefined;
  const { data } = file;
  if (typeof data === 'string') return { data, mimeType: mediaType };
  return data instanceof Uint8Array ? encodeImage({ data, mediaType }) : undefined;
}

async function validated(schema: unknown, args: unknown): Promise<unknown> {
  const result = await (schema as StandardSchemaWithJSON)['~standard'].validate(args);
  if (result.issues === undefined) return result.value;
  const issues = result.issues.map((issue) => {
    const path = (issue.path ?? []).map((key) => String(typeof key === 'object' ? key.key : key)).join('.');
    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });
  throw new Error(`invalid input: ${issues.join('; ')}`);
}

export function unlistable(name: string, schema: unknown): string | undefined {
  if (name in Object.prototype) return 'an MCP server cannot list a tool named like a property of every object: rename it';
  try {
    inputJsonSchema(schema);
    return undefined;
  } catch (error) {
    return `${message(error)}: give it a z.object() inputSchema`;
  }
}

function listedSchema(schema: unknown, redact: (text: string) => string): StandardSchemaWithJSON<Record<string, unknown>> {
  const standard = (schema as StandardSchemaWithJSON)['~standard'];
  let json: Record<string, unknown> | undefined;
  const listed = () => maskSchema((json ??= inputJsonSchema(schema)), redact) as Record<string, unknown>;
  return { '~standard': { version: 1, vendor: standard.vendor, validate: (value) => ({ value: value as Record<string, unknown> }), jsonSchema: { input: listed, output: listed } } };
}

function inputJsonSchema(schema: unknown): Record<string, unknown> {
  if ((typeof schema !== 'object' && typeof schema !== 'function') || schema === null || !('~standard' in schema)) throw new Error('its inputSchema is not a Standard Schema');
  const standard = (schema as StandardSchemaWithJSON)['~standard'];
  let json: Record<string, unknown>;
  if (typeof standard.jsonSchema?.input === 'function') {
    json = standard.jsonSchema.input({ target: 'draft-2020-12' });
  } else if ('_zod' in schema) {
    json = z.toJSONSchema(schema as z.ZodType, { target: 'draft-2020-12', io: 'input' });
  } else {
    throw new Error(`its inputSchema, a ${standard.vendor} schema, has no JSON Schema`);
  }
  if (json.type !== undefined && json.type !== 'object') throw new Error(`its inputSchema describes ${JSON.stringify(json.type)}, not an object`);
  if (!objectShaped(json, json, new Set())) throw new Error('its inputSchema is not an object, or a union of objects');
  return json;
}

function objectShaped(json: unknown, root: Record<string, unknown>, following: Set<string>): boolean {
  if (typeof json !== 'object' || json === null) return false;
  const node = json as Record<string, unknown>;
  const type = node['type'];
  if (type === 'object' || (Array.isArray(type) && type.length === 1 && type[0] === 'object')) return true;
  if (type !== undefined) return false;
  const ref = node['$ref'];
  if (typeof ref === 'string') {
    const local = /^#\/(\$defs|definitions)\/([^/~%]+)$/.exec(ref);
    if (local === null || following.has(ref)) return false;
    const defs = root[local[1]!] as Record<string, unknown> | undefined;
    return objectShaped(defs?.[local[2]!], root, new Set([...following, ref]));
  }
  if (['properties', 'patternProperties', 'additionalProperties', 'required'].some((key) => key in node)) return true;
  const members = ['anyOf', 'oneOf', 'allOf'].flatMap((key) => (Array.isArray(node[key]) ? (node[key] as unknown[]) : []));
  return members.length > 0 && members.every((member) => objectShaped(member, root, following));
}

const SCHEMA_APPLICATORS: ReadonlySet<string> = new Set([
  'additionalItems', 'additionalProperties', 'allOf', 'anyOf', 'contains', 'contentSchema', 'else', 'if', 'items',
  'not', 'oneOf', 'prefixItems', 'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
]);

const SCHEMA_NAME_MAPS: ReadonlySet<string> = new Set(['$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties']);

function maskSchema(node: unknown, redact: (text: string) => string): unknown {
  if (Array.isArray(node)) return node.map((item) => maskSchema(item, redact));
  if (typeof node !== 'object' || node === null) return node;
  const prototype: unknown = Object.getPrototypeOf(node);
  if (prototype !== Object.prototype && prototype !== null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]: [string, unknown]) => {
      if (key === 'description' || key === 'title' || key === '$comment') return [key, typeof value === 'string' ? redact(value) : value];
      if (SCHEMA_APPLICATORS.has(key)) return [key, maskSchema(value, redact)];
      if (SCHEMA_NAME_MAPS.has(key) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, schema]: [string, unknown]) => [name, maskSchema(schema, redact)]))];
      }
      return [key, value];
    }),
  );
}
