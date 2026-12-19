import { MODEL_UNREACHABLE_CODES } from '../agent/error.ts';
import type { AttemptSettlement, SurvivedFailure } from '../cache/context.ts';
import type { StepProgressFact, StepRecord, StepRecorder } from '../run/steps.ts';

/**
 * Watches a session's steps for failed agent steps and assertions. A test ends at
 * its failure; a program may catch one and go on. So each failure settles
 * only the recordings it found unconfirmed, as a run's failure does: dropped,
 * unless only a missing model explains it. Recordings made after it are
 * confirmed by the checks that pass after them.
 */
export class FailureWatch {
  private steps: StepRecorder | undefined;
  private readonly failures: SurvivedFailure[] = [];

  readonly onProgress = (progress: StepProgressFact, record: StepRecord): void => {
    // A program may catch a locator timeout on purpose to branch.
    if (progress.phase !== 'end' || progress.status === 'passed' || this.steps === undefined) return;
    if (progress.kind !== 'agent' && progress.kind !== 'assertion') return;
    const code = progress.error?.code;
    this.failures.push({
      lastVerifiedStepIndex: this.steps.lastVerifiedStepIndex,
      completedAgents: this.steps.completedAgentSteps,
      failedStepIndex: record.index,
      implicates: code === undefined || !MODEL_UNREACHABLE_CODES.has(code),
    });
  };

  watch(steps: StepRecorder): void {
    this.steps = steps;
  }

  /**
   * A completed step has independently checked its outcome. A later failure
   * still implicates earlier steps without a passing assertion between them.
   */
  settlement(steps: StepRecorder): AttemptSettlement {
    // A copy: a call the close cancels fails after this is read, and that failure is the close's, not the program's.
    return { passed: true, lastVerifiedStepIndex: steps.lastVerifiedStepIndex, implicatesUnconfirmed: false, survived: [...this.failures] };
  }
}
