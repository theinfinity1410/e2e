import type { LanguageModel } from 'ai';
import { AgentError, isAgentError, type ExecutorObservation, type StepExecutor, type StepExecutorContext, type StepTurn, type StepVerdict } from 'e2e';
import { ConfigurationError } from 'e2e/engine';
import { decide, type Decision } from './decide.ts';
import { perform, type Action } from './dispatch.ts';
import { actionSpace, type ActionSpace, type Control, type Element, type Operation, type Target } from './elements.ts';
import { PointLocator, type Aim } from './locator.ts';
import { checkModel, checkProviderOptions } from './model.ts';
import type { Point, Screenshot } from './overlay.ts';
import { nonSecretParams } from './params.ts';
import { describe, gated, invalid, need, pick, verdictOf, type Gates, type Verdict } from './picks.ts';
import { assertionRequest, completionRequest, operationRequest, targetRequest, type DecisionRequest, type HistoryEntry } from './questions.ts';
import { askText, DRAWN_FIELD, PATHS, TARGET, TARGET_WITH_KEYBOARD, TEXT, TEXT_WITH_INPUTS, type Ask, type FieldInput } from './text.ts';
import type { DecisionExecutorOptions } from './types.ts';
const RUNTIME_CODES = new Set(['STEP_BUDGET_EXHAUSTED', 'STEP_TIMEOUT', 'CANCELLED']);
const SECRET_FILL = /^fill secret "(?:[^"\\]|\\.)*"/;
/** Builds a step executor that acts through a decision model and an optional text model. */
export function decisionExecutor(options: DecisionExecutorOptions): StepExecutor {
  if (typeof options !== 'object' || options === null) {
    throw new ConfigurationError('INVALID_CONFIG', `decisionExecutor() takes an options object; ${EXAMPLE}`);
  }
  checkModel(options.model, { caller: 'decisionExecutor', questionType: 'choice', example: EXAMPLE });
  const gates: Gates = { minProbability: options.minProbability ?? 0, minConfidence: options.minConfidence ?? 0 };
  if (!inUnit(gates.minProbability) || !inUnit(gates.minConfidence)) {
    throw new ConfigurationError('INVALID_CONFIG', 'decisionExecutor({ minProbability, minConfidence }) must be between 0 and 1');
  }
  checkProviderOptions(options.providerOptions, 'decisionExecutor');
  if (options.vision !== undefined && typeof options.vision !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', 'decisionExecutor({ vision }) must be a boolean');
  }
  const textModel = options.textModel;
  return {
    name: 'decision',
    version: '2',
    cache: 'inherit',
    ...(textModel === undefined ? {} : { model: textModel }),
    ...(options.vision === true ? { vision: true } : {}),
    async runStep(ctx) {
      return new Step(ctx, options, gates).run();
    },
  };
}
const EXAMPLE = "pass an AI SDK decision model, e.g. decisionExecutor({ model: typeSafeAi.decisionModel('jev-latest') })";
function inUnit(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}
interface View {
  readonly path: string;
  readonly space: ActionSpace | undefined;
  readonly screenshot: Screenshot | undefined;
}
type Acting = View & { readonly space: ActionSpace };
interface Prepared {
  readonly action: Action;
  readonly label: string;
  readonly description: string;
  readonly targetAnswer?: Decision;
  readonly typed?: string;
}
type Next = Prepared | { readonly verdict: StepVerdict } | { readonly skip: string; readonly because: string };
type Check = Verdict | 'below gate' | 'incomplete observation';
class Step {
  private calls = 0;
  private readonly turns: StepTurn[] = [];
  private readonly transcript: string[] = [];
  private readonly history: HistoryEntry[];
  private readonly language: Exclude<LanguageModel, string> | undefined;
  private readonly canType: boolean;
  private readonly vision: boolean;
  private readonly locates: boolean;
  private readonly locator: PointLocator;
  private dismissalUncertain = false;
  private previousFingerprint: string | undefined;
  private origin: string | undefined;
  private pendingTurn: StepTurn | undefined;
  private rejectedTerminals = 0;
  private attached = false;
  constructor(
    private readonly ctx: StepExecutorContext,
    private readonly options: DecisionExecutorOptions,
    private readonly gates: Gates,
  ) {
    this.history = seedHistory(ctx);
    this.language = ctx.model as Exclude<LanguageModel, string> | undefined;
    this.canType = this.language !== undefined && ctx.target.verbs.has('type');
    this.vision = options.vision === true;
    this.locates = this.language !== undefined && options.model.supportedQuestionTypes.includes('score');
    this.locator = new PointLocator(ctx, (request) => this.ask(request), gates);
  }
  async run(): Promise<StepVerdict> {
    try {
      return await (this.ctx.step.kind === 'assert' ? this.judge() : this.act());
    } finally {
      this.attach();
    }
  }
  private async view(typing: boolean): Promise<View> {
    const observation = await this.ctx.observe({ tree: true, pixels: this.vision });
    const path = observation.path ?? '';
    const screenshot = this.vision ? observation.pixels : undefined;
    const tree = observation.tree;
    if (observation.treeUnavailable || tree === undefined || emptyTree(observation)) return { path, space: undefined, screenshot };
    if (observation.keyboardVisible === false) this.dismissalUncertain = false;
    const base = { path, viewport: observation.viewport, tree, keyboardVisible: observation.keyboardVisible, dismissalUncertain: this.dismissalUncertain };
    const seen = screenshot === undefined ? base : { ...base, pixels: screenshot, locates: this.locates };
    return { path, space: actionSpace(this.ctx, seen, typing), screenshot };
  }
  private async ask(request: DecisionRequest): Promise<Record<string, Decision> | undefined> {
    if (!this.spend()) return undefined;
    this.transcript.push(transcriptLine(request));
    const answers = await decide(this.ctx, this.options.model, request, this.options.providerOptions);
    this.transcript.push(JSON.stringify(answers));
    return answers;
  }
  private async askText<T>(spec: Ask<T>, operation: string, page: string, field?: FieldInput['field']): Promise<T | undefined> {
    if (this.language === undefined) throw invalid(`The decision model chose ${operation} with no text model configured.`);
    if (!this.spend()) return undefined;
    return askText(this.ctx, this.language, spec, {
      goal: this.ctx.step.instruction,
      context: this.ctx.agentContext ?? null,
      params: nonSecretParams(this.ctx.step.params),
      ...(operation === 'type' && this.ctx.step.inputParams !== undefined ? { inputParams: this.ctx.step.inputParams } : {}),
      ...(field === undefined ? {} : { field }),
      page,
      recentActions: this.history.slice(-spec.history),
    });
  }
  private spend(): boolean {
    if (this.calls >= this.ctx.budgets.maxModelCalls) return false;
    this.calls += 1;
    return true;
  }
  private budgetMessage(): string {
    return `The step did not conclude within its ${this.ctx.budgets.maxModelCalls} decision calls.`;
  }
  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.ctx.attachTurns(this.turns);
    this.ctx.attachTranscript(this.transcript.join('\n'));
  }
  private async judge(): Promise<StepVerdict> {
    const { path, space, screenshot } = await this.view(true);
    const pixelsOnly = this.ctx.step.vision === 'only';
    if (pixelsOnly && screenshot === undefined) {
      throw new AgentError('POLICY_DENIED', "agent.assert vision: 'only' requires available pixel evidence; the semantic tree is not judged instead");
    }
    if (space === undefined && !pixelsOnly) return inconclusive('A complete semantic observation is required.');
    const answers = await this.ask(assertionRequest(this.ctx.step.instruction, pixelsOnly ? '' : path, pixelsOnly ? undefined : space, screenshot));
    if (answers === undefined) return blocked(this.budgetMessage());
    const evidence = describe(need(answers.verdict, 'verdict'));
    const settled = verdictOf(answers.verdict, this.gates);
    if (settled === 'holds') return { status: 'passed', summary: `The screen shows the assertion holds (${evidence}).` };
    if (settled === 'fails') return { status: 'failed', errorCode: 'ASSERTION_FAILED', summary: `The screen contradicts the assertion (${evidence}).` };
    return inconclusive(`The screen does not settle the assertion (${evidence}).`);
  }
  private async act(): Promise<StepVerdict> {
    this.dismissalUncertain = await uncertainDismissal(this.ctx);
    for (;;) {
      const view = await this.view(this.canType);
      this.origin ??= view.path;
      if (view.space === undefined) return blocked('A complete semantic observation is required.');
      const acting: Acting = { ...view, space: view.space };
      await this.settle(acting);
      if (stalled(this.history)) return blocked('Three actions in a row failed or changed nothing on screen.');
      const decided = await this.ask(operationRequest(this.ctx, acting.space, this.history, acting.path));
      if (decided === undefined) return blocked(this.budgetMessage());
      const op = need(decided.operation, 'operation');
      if (!gated(op, this.gates)) return blocked(`The next operation is uncertain (${describe(op)}).`);
      if (op.choice === 'blocked') return blocked('The decision model cannot make progress.');
      if (op.choice === 'done' || op.choice === 'failed') {
        const terminal = await this.terminalCheck(op.choice);
        if (terminal !== undefined) return terminal;
        continue;
      }
      if (op.choice === undefined) throw invalid('The decision model chose an unavailable operation.');
      const next = await this.prepare(op.choice, acting);
      if ('verdict' in next) return next.verdict;
      if ('skip' in next) {
        this.history.push({ action: next.skip, error: next.because });
        continue;
      }
      await this.take(next, op);
    }
  }
  private async settle({ space, screenshot }: Acting): Promise<void> {
    const first = this.previousFingerprint === undefined;
    const changed = space.fingerprint !== this.previousFingerprint;
    this.previousFingerprint = space.fingerprint;
    if (this.pendingTurn !== undefined) {
      this.pendingTurn.outcome += changed ? ', page changed' : ', page unchanged';
      this.pendingTurn = undefined;
    }
    const previous = this.history.at(-1);
    if (previous !== undefined && !first) this.history[this.history.length - 1] = { ...previous, pageChanged: changed };
    await this.locator.settle(screenshot, space.keyboardVisible);
  }
  private async prepare(choice: string, view: Acting): Promise<Next> {
    const { space } = view;
    const control = space.control(choice);
    if (control !== undefined) {
      return { action: { operation: control }, label: CONTROL_LABELS[control], description: CONTROL_LABELS[control] };
    }
    const operation = space.operation(choice);
    if (operation === undefined) throw invalid('The decision model chose an unavailable operation.');
    if (operation === 'tap_at') return this.prepareTapAt(view);
    if (operation === 'type_at') return this.prepareTypeAt(view);
    const group = space.targets.get(operation);
    if (group === undefined) throw invalid('The decision model chose an unavailable operation.');
    const request = targetRequest(this.ctx, space, operation, this.history, view.path);
    const answers = Object.keys(request.questions).length === 0 ? {} : await this.ask(request);
    if (answers === undefined) return { verdict: blocked(this.budgetMessage()) };
    const chosen = pick(answers.target, group, this.gates, 'target', operation);
    if ('blocked' in chosen) return { verdict: blocked(chosen.blocked) };
    const { key, value: target } = chosen;
    const element = space.element(key);
    const field = fieldOf(key, element);
    const prepared = (action: Action, typed?: string): Prepared => ({
      action,
      label: callLabel(element, operation, target, typed),
      description: target.description,
      ...(chosen.answer === undefined ? {} : { targetAnswer: chosen.answer }),
      ...(typed === undefined ? {} : { typed }),
    });
    switch (operation) {
      case 'type': {
        const inputs = this.ctx.step.inputParams;
        const answer = await this.askText(inputs === undefined ? TEXT : TEXT_WITH_INPUTS, operation, space.pageText, field);
        if (answer === undefined) return { verdict: blocked(this.budgetMessage()) };
        if (answer.param != null) {
          if (answer.text !== null || !inputs?.includes(answer.param)) throw invalid('Expected one declared field input or literal text.');
          return prepared({ operation: 'typeParam', target, path: answer.param }, `param ${answer.param}`);
        }
        if (answer.text === null || answer.text === '') return { skip: target.description, because: 'no value for this field' };
        return prepared({ operation, target, text: answer.text }, answer.text);
      }
      case 'upload': {
        const answer = await this.askText(PATHS, operation, space.pageText, field);
        if (answer === undefined) return { verdict: blocked(this.budgetMessage()) };
        if (answer.paths.length === 0) return { skip: target.description, because: 'no files for this input' };
        return prepared({ operation, target, paths: answer.paths }, answer.paths.join(', '));
      }
      case 'drag': {
        const destination = pick(answers.destination, space.destinations, this.gates, 'destination', operation);
        if ('blocked' in destination) return { verdict: blocked(destination.blocked) };
        if (destination.value.id === target.id) return { verdict: blocked('The decision model chose to drag an element onto itself.') };
        return prepared({ operation, target, destinationId: destination.value.id }, `onto ${destination.value.label}`);
      }
      case 'typeSecret': {
        const secret = pick(answers.secret, new Map(this.ctx.step.secrets.map((entry) => [entry.name, entry])), this.gates, 'secret', operation);
        if ('blocked' in secret) return { verdict: blocked(secret.blocked) };
        return prepared({ operation, target, name: secret.value.name });
      }
      default:
        return prepared({ operation, target });
    }
  }
  private async prepareTapAt(view: Acting): Promise<Next> {
    if (view.screenshot === undefined) throw invalid('The decision model chose tap_at with no screenshot.');
    const named = await this.askText(view.space.keyboardVisible ? TARGET_WITH_KEYBOARD : TARGET, 'tap_at', view.space.pageText);
    if (named === undefined) return { verdict: blocked(this.budgetMessage()) };
    const found = await this.pointFor(view, view.screenshot, named.target, 'control');
    if ('verdict' in found) return found;
    const label = `tap ${named.target} at (${found.x}, ${found.y})`;
    return { action: { operation: 'tap_at', point: found }, label, description: label };
  }
  private async prepareTypeAt(view: Acting): Promise<Next> {
    if (view.screenshot === undefined) throw invalid('The decision model chose type_at with no screenshot.');
    const named = await this.askText(DRAWN_FIELD, 'type_at', view.space.pageText);
    if (named === undefined) return { verdict: blocked(this.budgetMessage()) };
    if (named.text === null || named.text === '') return { skip: named.target, because: 'no value for this field' };
    const found = await this.pointFor(view, view.screenshot, named.target, 'field');
    if ('verdict' in found) return found;
    const label = `type into ${named.target} at (${found.x}, ${found.y})`;
    return { action: { operation: 'type_at', point: found, text: named.text }, label, description: label, typed: named.text };
  }
  private async pointFor({ path }: Acting, screenshot: Screenshot, wanted: string, aim: Aim): Promise<Point | { verdict: StepVerdict }> {
    const point = this.locator.known(path, wanted, aim) ?? (await this.locator.locate(screenshot, path, wanted, aim));
    if (point === undefined) return { verdict: blocked(this.budgetMessage()) };
    if ('uncertain' in point) return { verdict: blocked(`The tap point is uncertain (${point.uncertain}).`) };
    await this.locator.tapped(path, wanted, aim, point, screenshot);
    return point;
  }
  private async take({ action, label, description, targetAnswer, typed }: Prepared, op: Decision): Promise<void> {
    const targetPart = targetAnswer === undefined ? '' : `, target p=${targetAnswer.probability.toFixed(3)}`;
    const turn: StepTurn = { index: this.turns.length + 1, calls: [label], outcome: `op p=${op.probability.toFixed(3)}${targetPart}` };
    this.turns.push(turn);
    this.pendingTurn = turn;
    const entry: HistoryEntry = { action: description, ...(typed === undefined ? {} : { text: typed }) };
    try {
      const note = await perform(this.ctx, action);
      this.history.push(note === undefined ? entry : { ...entry, note });
    } catch (error) {
      this.locator.discardPending();
      const code = isAgentError(error) ? error.code : undefined;
      if (code !== undefined && RUNTIME_CODES.has(code)) throw error;
      if (action.operation === 'dismiss_keyboard' && mayHaveCommitted(error)) {
        this.dismissalUncertain = true;
        this.history.push({ ...entry, error: 'ACTION_MAY_HAVE_COMMITTED', uncertain: true });
        return;
      }
      this.history.push({ ...entry, error: code ?? (error instanceof Error ? error.name : 'unknown') });
    }
  }
  private async terminalCheck(claim: 'done' | 'failed'): Promise<StepVerdict | undefined> {
    const { path, space, screenshot } = await this.view(true);
    if (space === undefined) return this.rejectClaim(claim, 'incomplete observation');
    const answers = await this.ask(completionRequest(this.ctx, space, this.history, path, screenshot, this.origin));
    if (answers === undefined) return blocked(this.budgetMessage());
    const evidence = describe(need(answers.verdict, 'verdict'));
    const settled = verdictOf(answers.verdict, this.gates);
    if (claim === 'done' && settled === 'holds') return { status: 'passed', summary: `The screen shows the step is done (${evidence}).` };
    if (claim === 'failed' && settled === 'fails') {
      return { status: 'failed', errorCode: 'ACTION_FAILED', summary: `The screen shows the step failed (${evidence}).` };
    }
    return this.rejectClaim(claim, settled);
  }
  private rejectClaim(claim: 'done' | 'failed', check: Check): StepVerdict | undefined {
    this.rejectedTerminals += 1;
    this.history.push({ action: claim, error: `check: ${check}` });
    if (this.rejectedTerminals < 2) return undefined;
    if (check === 'fails') {
      return { status: 'failed', errorCode: 'ACTION_FAILED', summary: `The screen contradicts the ${claim} claim.` };
    }
    return blocked(`The screen does not confirm the ${claim} claim (check: ${check}).`);
  }
}
async function uncertainDismissal(ctx: StepExecutorContext): Promise<boolean> {
  const summary = ctx.replayedPrefix?.uncertainAction;
  if (summary === undefined) return false;
  const label = CONTROL_LABELS.dismiss_keyboard;
  if (summary === label) return true;
  const agent = await import('e2e/agent');
  return agent.redactStepText?.(ctx, label) === summary;
}
function mayHaveCommitted(error: unknown): boolean {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if ('code' in error && error.code === 'ACTION_MAY_HAVE_COMMITTED') return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}
const CONTROL_LABELS: Readonly<Record<Control, string>> = {
  scroll_up: 'scroll viewport up',
  scroll_down: 'scroll viewport down',
  back: 'back one step in history',
  dismiss_keyboard: 'dismiss the keyboard',
};
function fieldOf(key: string, element: Element | undefined): NonNullable<FieldInput['field']> {
  if (element === undefined) return { label: key, role: 'textbox' };
  return { label: element.label, role: element.role, ...(element.value === undefined ? {} : { value: element.value }) };
}
function callLabel(element: Element | undefined, operation: Operation, target: Target, text?: string): string {
  if (element === undefined) return target.description;
  const value = text === undefined ? '' : ` = ${JSON.stringify(text)}`;
  return `${operation} [${element.index}] ${element.role} ${JSON.stringify(element.label)}${value}`;
}
function transcriptLine(request: DecisionRequest): string {
  const { screenshot, ...rest } = request;
  return JSON.stringify(screenshot === undefined ? rest : { ...rest, screenshot: `${screenshot.width}x${screenshot.height}` });
}
function seedHistory(ctx: StepExecutorContext): HistoryEntry[] {
  const prefix = ctx.replayedPrefix;
  if (prefix === undefined) return [];
  const redact = (summary: string): string => summary.replace(SECRET_FILL, 'fill secret <secret>');
  const seeded: HistoryEntry[] = prefix.replayedActions.map((action) => ({ action: redact(action), replayed: true as const }));
  if (prefix.uncertainAction !== undefined) {
    seeded.push({ action: redact(prefix.uncertainAction), replayed: true, uncertain: true });
  }
  return seeded;
}
function stalled(history: readonly HistoryEntry[]): boolean {
  if (history.length < 3) return false;
  return history.slice(-3).every((entry) => entry.error !== undefined || entry.pageChanged === false);
}
function emptyTree(observation: ExecutorObservation): boolean {
  const tree = observation.tree;
  return tree === undefined || ((tree.children ?? []).length === 0 && observation.text.trim() === '');
}
function blocked(summary: string): StepVerdict {
  return { status: 'blocked', errorCode: 'AUTOMATION_UNSUPPORTED', summary };
}
function inconclusive(summary: string): StepVerdict {
  return { status: 'failed', errorCode: 'ASSERTION_INCONCLUSIVE', summary };
}
