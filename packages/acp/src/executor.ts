import { randomUUID } from 'node:crypto';
import { AgentError, type ExecutorExtension, type JsonValue, type StepExecutor, type StepExecutorContext, type StepVerdict } from 'e2e';
import { BASE_RULES, redactSecrets, redactStepText, VERDICT_RULES } from 'e2e/agent';
import { ConfigurationError } from 'e2e/engine';
import { claudeCodeLaunch, codexLaunch, registerSavedCodexLogin } from './presets.ts';
import { antigravityLaunch, devinLaunch } from './native-presets.ts';
import { holdSession, type HeldSession } from './held.ts';
import { agentEnvironment, registerAgentProviderKeys, type AcpSession, type AgentLaunch, type TurnReport } from './session.ts';
import { activeStep, missingTools, openingScreen, stepTools, unlistable, verdictOf, type ActiveStep, type ExtraTools, type StepSlot } from './tools.ts';
import type { ServedTool } from './mcp.ts';
import type { AcpAgentOptions, AcpOptions, NativeAcpOptions } from './types.ts';
import { createAnswer } from './judgment.ts';
import { message, turnUsage, untilAborted } from './turns.ts';

const SESSION_RULES = `This conversation drives a real application for an end-to-end test, one step per message: an action to perform, or an assertion to judge, with the current screen.
Use only the tools of this conversation. You have no access to the application's source, files, shell, or network.
The rules below are for each step. A step ends when you call complete_step; then wait for the next message. For an assertion, judge the condition from the screen without changing anything.`;

const RULES = `${SESSION_RULES}\n\n${BASE_RULES}\n\n${VERDICT_RULES}`;

/** Opens a step that only judges whether its actions, which may already have run, reached the outcome. */
const VERIFY_ONLY =
  'Verify only: this step\'s actions may already have run, and the runner could not confirm their outcome. Do not act: no tap, type, press, scroll, navigation, or tool that changes anything. ' +
  'Judge from the current screen alone whether it shows the outcome the step asks for: call complete_step with passed when it does, and failed when it does not or when you cannot tell.';

/** Asks a step whose actions are recorded for replay for the checks that replay runs. */
const RECORDING =
  'This step is recorded for replay: with a passed verdict, send verify as complete_step describes it, written from a screen you saw after your last action.';

/** How long a step waits for the turn of a step the runner gave up on to stop. */
const LAST_TURN_GRACE_MS = 5_000;

interface Held {
  readonly agent: HeldSession;
  readonly slot: StepSlot;
  readonly tools: readonly ServedTool[];
  readonly offered: ExtraTools;
  readonly attemptId: string;
  turn: Promise<unknown> | undefined;
}

/**
 * Runs agent steps on any agent that speaks ACP on stdio: one agent session
 * per test attempt for `agent.act` and `agent.assert`, started by its first
 * agent step and closed when the attempt ends, and one more for
 * `agent.waitFor` and `agent.extract` (`judgment.ts`).
 */
export function acp(options: AcpOptions): StepExecutor {
  if (typeof options !== 'object' || options === null || typeof options.command !== 'string' || options.command === '') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "acp() takes { command, args }, e.g. acp({ command: 'agent', args: ['acp'] }), or use claudeCode() or codex()",
    );
  }
  const launch: AgentLaunch = {
    command: options.command,
    args: options.args ?? [],
    env: options.env,
    model: options.model,
    effort: options.effort,
    mode: options.mode,
    sessionMeta: options.sessionMeta,
  };
  return executor(options.name ?? 'acp', options, { launch: async () => launch, registerLogin: NO_LOGIN, extra: {} });
}

/** Claude Code through Zed's adapter (`@agentclientprotocol/claude-agent-acp`), signed in with your `claude` login. */
export function claudeCode(options: AcpAgentOptions = {}): StepExecutor {
  return executor(options.name ?? 'claude-code', options, { launch: claudeCodeLaunch(options), registerLogin: NO_LOGIN, extra: {} });
}

/** Codex through its adapter (`@agentclientprotocol/codex-acp`), signed in with your `codex` login, or with `OPENAI_API_KEY` when Codex has none. */
export function codex(options: AcpAgentOptions = {}): StepExecutor {
  return executor(options.name ?? 'codex', options, { launch: codexLaunch(options), registerLogin: () => registerSavedCodexLogin(options.env), extra: {} });
}

/** Devin CLI through its native ACP command. Model aliases are resolved by the CLI. */
export function devin(options: NativeAcpOptions = {}): StepExecutor {
  return executor(options.name ?? 'devin', options, { launch: async () => devinLaunch(options), registerLogin: NO_LOGIN, extra: {} });
}

/** Google Antigravity CLI through its native ACP command. */
export function antigravity(options: NativeAcpOptions = {}): StepExecutor {
  return executor(options.name ?? 'antigravity', options, { launch: async () => antigravityLaunch(options), registerLogin: NO_LOGIN, extra: {} });
}

interface Agent {
  readonly launch: () => Promise<AgentLaunch>;
  readonly registerLogin: () => void;
  readonly extra: ExtraTools;
}

const NO_LOGIN = (): void => undefined;

function executor(name: string, options: AcpAgentOptions, agent: Agent): StepExecutor {
  const { launch, registerLogin, extra } = agent;
  registerAgentProviderKeys(agentEnvironment(process.env, options.env));
  registerLogin();
  const memoryKey = `@e2e-dev/acp.session.${randomUUID()}`;
  async function opened(ctx: StepExecutorContext): Promise<{ held: Held; session: AcpSession; active: ActiveStep; text: string }> {
    const { held, session } = await ready(ctx, agent, memoryKey);
    ctx.signal.throwIfAborted();
    const active = activeStep(ctx, offeredBy(ctx, extra));
    const rules = held.agent.introduced ? undefined : [
      RULES,
      `Use the tools on the ${session.serverName} MCP server. If they are not listed directly, use your MCP discovery and call tools with that server name.`,
      options.system,
      ctx.agentContext,
    ];
    const text = redactStepText(ctx, await untilAborted(stepMessage(active, held.tools, rules), ctx.signal));
    ctx.signal.throwIfAborted();
    if (held.agent.closed) return opened(ctx);
    return { held, session, active, text };
  }
  return {
    name,
    version: '1',
    cache: 'inherit',
    tools: true,
    async runStep(ctx) {
      checkStepTools(ctx);
      const { held, session, active, text } = await opened(ctx);
      held.agent.introduced = true;
      held.slot.active = active;
      const cancel = () => session.cancel();
      ctx.signal.addEventListener('abort', cancel, { once: true });
      let report: TurnReport;
      try {
        const turn = session.prompt(text);
        held.turn = turn;
        report = await untilAborted(turn, ctx.signal);
      } catch (error) {
        ctx.signal.throwIfAborted();
        held.agent.close();
        throw new AgentError('MODEL_PROVIDER_FAILED', `The ACP agent session failed: ${message(error)}`, { cause: error });
      } finally {
        if (held.slot.active === active) held.slot.active = undefined;
        ctx.signal.removeEventListener('abort', cancel);
        if (active.denied !== undefined) held.agent.close();
        registerLogin();
      }
      ctx.attachTranscript(transcript(text, active, report));
      if (!ctx.signal.aborted) ctx.budgets.recordModelCall(turnUsage(session, report));
      if (active.halted !== undefined) throw active.halted;
      ctx.signal.throwIfAborted();
      if (active.denied !== undefined) return ownToolUsed(active.denied);
      return verdictOf(active) ?? noConclusion(report);
    },
    answer: createAnswer(launch, registerLogin),
    extend: (extension: ExecutorExtension) =>
      executor(name, withSystem(options, extension.system), { ...agent, extra: { ...extra, ...extension.tools } }),
  };
}

async function ready(ctx: StepExecutorContext, agent: Agent, memoryKey: string): Promise<{ held: Held; session: AcpSession }> {
  const held = hold(ctx, agent, memoryKey);
  const session = await held.agent.started(ctx.signal);
  if (!(await settled(held.turn, LAST_TURN_GRACE_MS, ctx.signal))) {
    held.agent.close();
    throw new AgentError('MODEL_PROVIDER_FAILED', 'The ACP agent did not stop the turn of a step that already ended');
  }
  if (held.agent.closed) return ready(ctx, agent, memoryKey);
  if (!lists(held, offeredBy(ctx, agent.extra))) {
    held.agent.close();
    return ready(ctx, agent, memoryKey);
  }
  return { held, session };
}

function hold(ctx: StepExecutorContext, agent: Agent, memoryKey: string): Held {
  const { memory } = ctx.attempt;
  const existing = memory.get(memoryKey) as Held | undefined;
  if (existing !== undefined && !existing.agent.closed) return existing;
  const slot: StepSlot = { active: undefined, halt: () => session.cancel() };
  const kept = existing?.attemptId === ctx.attempt.attemptId ? existing.offered : {};
  const offered = { ...kept, ...offeredBy(ctx, agent.extra) };
  const tools = stepTools(slot, ctx, offered);
  const session = holdSession({
    launch: agent.launch,
    registerLogin: agent.registerLogin,
    tools,
    attempt: ctx.attempt,
    signal: ctx.signal,
    ownTool: (title) => {
      if (slot.active === undefined) return session.close();
      slot.active.denied ??= title;
      session.cancel();
    },
  });
  const held: Held = { agent: session, slot, tools, offered, attemptId: ctx.attempt.attemptId, turn: undefined };
  memory.set(memoryKey, held);
  return held;
}

function offeredBy(ctx: StepExecutorContext, extra: ExtraTools): ExtraTools {
  const offered = ctx.step.tools === undefined ? extra : { ...extra, ...ctx.step.tools };
  return Object.fromEntries(Object.entries(offered).filter(([, defined]) => appliesTo(defined, ctx)));
}

function appliesTo(defined: ExtraTools[string], ctx: StepExecutorContext): boolean {
  return defined.annotations.platforms === undefined || defined.annotations.platforms.includes(ctx.target.platform);
}

function lists(held: Held, offered: ExtraTools): boolean {
  return Object.entries(offered).every(([name, tool]) => held.offered[name] === tool);
}

function checkStepTools(ctx: StepExecutorContext): void {
  for (const [name, defined] of Object.entries(ctx.step.tools ?? {})) {
    if (!appliesTo(defined, ctx)) continue;
    const unlisted = unlistable(name, (defined.tool as { inputSchema?: unknown }).inputSchema);
    if (unlisted !== undefined) throw new AgentError('POLICY_DENIED', `agent.act options.tools.${name} cannot be listed to an ACP agent: ${unlisted}`);
  }
}

async function stepMessage(active: ActiveStep, tools: readonly ServedTool[], introduction: (string | undefined)[] | undefined): Promise<string> {
  const { ctx } = active;
  const parts: string[] = [];
  if (introduction !== undefined) parts.push(...introduction.filter((part): part is string => part !== undefined && part.trim() !== ''));
  const { step } = ctx;
  const verifyOnly = ctx.verifyOnly === true;
  const label = verifyOnly ? 'Step to verify, without acting' : 'Step';
  parts.push(`${step.kind === 'assert' ? 'Assertion' : label}: ${step.instruction}`);
  if (verifyOnly) {
    parts.push(VERIFY_ONLY);
    if (!ctx.replayedPrefix) parts.push('No action ran in this step. Its checks already passed on arrival. Fail if the goal requires a new action or a fresh result.');
  } else if (ctx.recordChecks !== undefined && step.kind === 'act') {
    parts.push(RECORDING);
  }
  const params = plainParams(step.params);
  if (params !== undefined) parts.push(`Parameters: ${JSON.stringify(params)}`);
  if (step.secrets.length > 0) {
    parts.push(`Secrets to fill with type_secret, by name: ${step.secrets.map((secret) => `${secret.name} (${secret.purpose})`).join(', ')}`);
  }
  const missing = missingTools(active, tools);
  if (missing.length > 0) parts.push(`Not offered in this step: ${missing.join(', ')}.`);
  if (ctx.ledger !== '') parts.push(`Steps completed so far in this test, including any replayed without you:\n${ctx.ledger}`);
  const prefix = ctx.replayedPrefix;
  if (prefix !== undefined) {
    const judge = verifyOnly ? 'Judge the current screen; do not act.' : undefined;
    parts.push(
      prefix.replayedActions.length === 0
        ? `A cached replay started this step and stopped (${prefix.stopReason}) before any recorded action completed. ${judge ?? 'Continue from the current screen.'}`
        : `A cached replay already performed these actions for this step: ${prefix.replayedActions.join('; ')}. It stopped (${prefix.stopReason}). ${judge ?? 'Continue from the current screen; do not redo them.'}`,
    );
    if (prefix.uncertainAction !== undefined) {
      parts.push(`This replayed action may have taken effect although it failed: ${prefix.uncertainAction}. Check the screen before doing anything like it again.`);
    }
  }
  parts.push(await openingScreen(active));
  return parts.join('\n\n');
}

function plainParams(params: Readonly<Record<string, JsonValue>> | undefined): Record<string, JsonValue> | undefined {
  if (params === undefined) return undefined;
  const plain = Object.fromEntries(
    Object.entries(params).filter(([, value]) => !isSecretPlaceholder(value)),
  );
  return Object.keys(plain).length === 0 ? undefined : plain;
}

function isSecretPlaceholder(value: JsonValue): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (value as Record<string, JsonValue>)['kind'] === 'secret';
}

async function settled(promise: Promise<unknown> | undefined, ms: number, signal: AbortSignal): Promise<boolean> {
  if (promise === undefined) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const done = promise.then(
    () => true,
    () => true,
  );
  return untilAborted(Promise.race([done, timeout]), signal).finally(() => clearTimeout(timer));
}

function ownToolUsed(title: string): StepVerdict {
  return {
    status: 'failed',
    errorCode: 'POLICY_DENIED',
    summary: `The agent ran a tool of its own without asking (${title}); only the step tools may act, so the step was stopped.`,
  };
}

function noConclusion(report: TurnReport): StepVerdict {
  const text = redactSecrets(report.text.trim());
  const said = text.slice(text.lastIndexOf('\n') + 1).slice(0, 300);
  return {
    status: 'failed',
    errorCode: 'STEP_NO_CONCLUSION',
    summary: `The agent ended its turn (${report.stopReason}) without complete_step${said === '' ? '' : `: ${said}`}`,
  };
}

function transcript(prompt: string, active: ActiveStep, report: TurnReport): string {
  return [
    `> ${prompt}`,
    `tools: ${active.calls.join(', ') || 'none'}`,
    ...(report.rejected.length === 0 ? [] : [`rejected tools of the agent's own: ${report.rejected.join(', ')}`]),
    ...(report.ran.length === 0 ? [] : [`tools of the agent's own that ran without asking: ${report.ran.join(', ')}`]),
    `stop: ${report.stopReason}`,
    report.text,
  ].join('\n');
}

function withSystem(options: AcpAgentOptions, added: string | undefined): AcpAgentOptions {
  const system = [options.system, added].filter((part): part is string => part !== undefined && part.trim() !== '').join('\n\n');
  return system === '' ? options : { ...options, system };
}
