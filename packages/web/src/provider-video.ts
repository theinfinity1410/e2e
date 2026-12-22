import { randomUUID } from 'node:crypto';
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { callAborted, EngineError, type VideoSegment } from '@e2e-dev/core/engine';
import { stopProviderRecording } from './provider-recording.ts';
import type { LeaseRecording } from './provider.ts';

const LATE_STOP_MS = 10_000;

export class ProviderVideo {
  private started: LeaseRecording | undefined;
  private stopping: Promise<readonly VideoSegment[]> | undefined;
  private abandoned = false;

  constructor(
    private readonly record: (signal: AbortSignal) => Promise<LeaseRecording>,
    private readonly dir: string,
  ) {}

  async arm(signal: AbortSignal): Promise<void> {
    const started = await this.record(signal);
    if (!signal.aborted && !this.abandoned) {
      this.started = started;
      return;
    }
    await this.discard(started);
    throw signal.aborted ? callAborted(signal, 'video') : new EngineError('INVALID_STATE', 'the video started after its handle closed', { retryable: false });
  }

  stop(signal: AbortSignal): Promise<readonly VideoSegment[]> {
    const started = this.started;
    if (started === undefined) return Promise.resolve([]);
    this.stopping ??= this.stopLease(started, this.recordingDir(), signal).then(
      (segment) => {
        if (this.started === started) this.started = undefined;
        return [segment];
      },
    ).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  async abandon(signal: AbortSignal): Promise<void> {
    this.abandoned = true;
    await this.stop(signal).catch(() => undefined);
  }

  private async discard(started: LeaseRecording): Promise<void> {
    const dir = this.recordingDir();
    await this.stopLease(started, dir, AbortSignal.timeout(LATE_STOP_MS)).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (this.abandoned) await rmdir(this.dir).catch(() => undefined);
  }

  private stopLease(started: LeaseRecording, dir: string, signal: AbortSignal): Promise<VideoSegment> {
    return stopProviderRecording(started.recording, {
      dir,
      provider: started.provider,
      leaseId: started.leaseId,
      signal,
    });
  }

  private recordingDir(): string {
    return path.join(this.dir, randomUUID().slice(0, 8));
  }
}
