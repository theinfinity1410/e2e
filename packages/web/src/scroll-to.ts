import { EngineError, type ScrollEdge } from '@e2e-dev/core/engine';

export function scrollTimeout(edge: ScrollEdge, jumps: number, grew: boolean): EngineError {
  if (jumps === 0) return new EngineError('OPERATION_TIMEOUT', `the budget ran out before the first jump toward the ${edge} edge`, { retryable: false });
  const done = `${jumps} ${jumps === 1 ? 'jump' : 'jumps'}`;
  const reason = grew
    ? `more content kept loading at the ${edge} edge after ${done}, until the budget ran out`
    : `the budget ran out after ${done}, before a jump confirmed the ${edge} edge`;
  return new EngineError('OPERATION_TIMEOUT', reason, { retryable: false });
}
