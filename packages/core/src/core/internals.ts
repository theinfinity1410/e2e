import { MODEL_UNREACHABLE_CODES } from '../agent/error.ts';
import type { AttemptSettlement, SurvivedFailure } from '../cache/context.ts';
import type { StepProgressFact, StepRecord, StepRecorder } from '../run/steps.ts';

export class FailureWatch {
  private steps: StepRecorder | undefined;
  private readonly failures: SurvivedFailure[] = [];

  readonly onProgress = (progress: StepProgressFact, record: StepRecord): void => {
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

  settlement(steps: StepRecorder): AttemptSettlement {
    return { passed: true, lastVerifiedStepIndex: steps.lastVerifiedStepIndex, implicatesUnconfirmed: false, survived: [...this.failures] };
  }
}
