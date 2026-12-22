import { TestError } from '@e2e-dev/core/engine';

export function downloadTimeout(api: string, waitMs: number, triggerMs: number | undefined, started: number, count: number): TestError {
  if (triggerMs === undefined) return new TestError('ACTION_FAILED', `${api} exceeded its timeout of ${waitMs}ms`);
  if (started < count) {
    const progress = count === 1 ? 'no download' : `${started} of ${count} downloads`;
    return new TestError('ACTION_FAILED', `${progress} started within ${waitMs}ms; the trigger resolved after ${triggerMs}ms`);
  }
  const subject = count === 1 ? 'the download' : `${count} downloads`;
  return new TestError('ACTION_FAILED', `${subject} did not finish within ${waitMs}ms`);
}
