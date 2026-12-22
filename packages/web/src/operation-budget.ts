import { callAborted, EngineError, isTimeoutReason, raceAbort, type EngineCall } from '@e2e-dev/core/engine';

export interface ConnectionBudget {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

const TIMEOUT_LEAD_MS = 250;

export type OperationBound = 'deadline' | 'full' | 'test-code' | 'mutation';

export function withOperationDeadline<T>(
  budget: ConnectionBudget,
  label: string,
  work: (remaining: () => ConnectionBudget) => Promise<T>,
  bound: OperationBound = 'deadline',
): Promise<T> {
  if (bound === 'mutation') {
    if (budget.signal.aborted) return Promise.reject(callAborted(budget.signal, label));
    return work(() => budget);
  }
  if (bound === 'test-code') {
    const endsAt = Date.now() + budget.timeoutMs;
    return raceAbort(
      () => work(() => {
        if (budget.signal.aborted) throw callAborted(budget.signal, label);
        return { signal: budget.signal, timeoutMs: Math.max(1, endsAt - Date.now()) };
      }),
      budget.signal,
      label,
    );
  }
  if (bound === 'full') return withConnectionBudget(budget, label, work);
  return withConnectionBudget(budget, label, (remaining) =>
    work(() => {
      const current = remaining();
      const lead = Math.min(TIMEOUT_LEAD_MS, current.timeoutMs / 2);
      return { signal: current.signal, timeoutMs: Math.ceil(current.timeoutMs - lead) };
    }),
  );
}

export async function withConnectionBudget<T>(
  budget: ConnectionBudget,
  label: string,
  work: (remaining: () => ConnectionBudget) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([budget.signal, controller.signal]);
  const endsAt = Date.now() + budget.timeoutMs;
  const timeout = () => new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false });
  const timer = setTimeout(() => controller.abort(timeout()), Math.max(0, budget.timeoutMs));
  const remaining = (): ConnectionBudget => {
    if (signal.aborted) throw callAborted(signal, label);
    const timeoutMs = endsAt - Date.now();
    if (timeoutMs <= 0) {
      controller.abort(timeout());
      throw callAborted(signal, label);
    }
    return { signal, timeoutMs };
  };
  try {
    return await raceAbort(() => work(remaining), signal, label);
  } catch (cause) {
    if (budget.signal.aborted) throw callAborted(budget.signal, label);
    if (signal.aborted) throw callAborted(signal, label);
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

export function callTimedOut(call: EngineCall): boolean {
  return call.signal.aborted && isTimeoutReason(call.signal.reason);
}
