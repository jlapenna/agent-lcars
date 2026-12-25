import { asRecord } from '@agent-lcars/telemetry';

import {
  SHARE_RETRY_INITIAL_MS,
  SHARE_RETRY_MAX_MS,
  SHARER_SNAPSHOT_MSG,
  SHARER_STATUS_MSG,
} from '../transcript-sharer';
import type { DeliveryLog } from './delivery-agent';
import type { DeliveryMetrics } from './metrics';

/** The sharer process, as the supervisor needs it. */
export interface SharerProcess {
  /** One call per line the process prints. */
  onLine(listener: (line: string) => void): void;
  onExit(listener: () => void): void;
  /** Ask it to stop; it removes its live windows first. */
  stop(): void;
}

export interface TranscriptSharingSupervisorDeps {
  /** Whether the operator's standing consent file grants consent now. */
  readonly consentStands: () => boolean;
  readonly start: () => SharerProcess;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/**
 * Runs the transcript sharer while the operator's standing consent is in
 * force, so the agent itself loads no Firestore or Storage client. A sharer
 * that exits while consent stands is restarted with a doubling delay.
 */
export class TranscriptSharingSupervisor {
  private process: SharerProcess | undefined;
  private failures = 0;
  private nextStartAt = 0;
  private startedAt = 0;

  constructor(private readonly deps: TranscriptSharingSupervisorDeps) {}

  tick(): void {
    const { metrics } = this.deps;
    if (!this.deps.consentStands()) {
      // The sharer notices by itself too; asking makes it prompt.
      this.process?.stop();
      this.failures = 0;
      this.nextStartAt = 0;
      if (!this.process) metrics.transcriptSharing = 'off';
      return;
    }
    if (this.process || this.deps.now() < this.nextStartAt) return;
    let started: SharerProcess;
    try {
      started = this.deps.start();
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error));
      return;
    }
    this.process = started;
    this.startedAt = this.deps.now();
    metrics.transcriptSharing = 'running';
    started.onLine((line) => {
      if (this.process === started) this.line(line);
    });
    started.onExit(() => {
      if (this.process !== started) return;
      this.process = undefined;
      metrics.transcriptSharingSessions = { following: 0, retrying: 0 };
      // One that ran for a while had recovered: its delay starts over.
      if (this.deps.now() - this.startedAt >= SHARE_RETRY_MAX_MS)
        this.failures = 0;
      if (this.deps.consentStands()) this.failed('exited');
      else metrics.transcriptSharing = 'off';
    });
  }

  stop(): void {
    this.process?.stop();
  }

  private failed(reason: string): void {
    this.failures += 1;
    const delay = Math.min(
      SHARE_RETRY_INITIAL_MS * 2 ** (this.failures - 1),
      SHARE_RETRY_MAX_MS,
    );
    this.nextStartAt = this.deps.now() + delay;
    this.deps.metrics.transcriptSharing = 'failed';
    this.deps.log({
      level: 'error',
      msg: 'transcript sharer stopped; restarting',
      reason,
      retryInMs: delay,
    });
  }

  private line(line: string): void {
    let entry: Record<string, unknown> | undefined;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      entry = undefined;
    }
    const msg = entry?.['msg'];
    if (!entry || typeof msg !== 'string') return;
    if (msg === SHARER_STATUS_MSG) {
      const following = entry['following'];
      const retrying = entry['retrying'];
      if (typeof following === 'number' && typeof retrying === 'number') {
        this.deps.metrics.transcriptSharingSessions = { following, retrying };
      }
      return;
    }
    if (msg === SHARER_SNAPSHOT_MSG) {
      this.deps.metrics.countTranscriptSnapshot(
        entry['outcome'] === 'archived' ? 'archived' : 'failed',
      );
    }
    const level = entry['level'];
    this.deps.log({
      ...entry,
      level: level === 'warn' || level === 'error' ? level : 'info',
      msg,
    });
  }
}
