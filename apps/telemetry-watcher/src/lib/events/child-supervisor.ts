import { asRecord } from '@agent-lcars/telemetry';

import {
  SHARE_RETRY_INITIAL_MS,
  SHARE_RETRY_MAX_MS,
} from '../transcript-sharer';
import type { DeliveryLog } from './delivery-agent';

/** A process the agent runs beside itself, as its supervisor needs it. */
export interface ChildAgent {
  /** One call per line the process prints. */
  onLine(listener: (line: string) => void): void;
  onExit(listener: () => void): void;
  /** Writes one line to its standard input. */
  send?(line: string): void;
  /** Ask it to stop. */
  stop(): void;
}

export interface ChildSupervisorDeps {
  /** Whether the process should run now. */
  readonly wanted: () => boolean;
  readonly start: () => ChildAgent;
  readonly onState: (state: 'off' | 'running' | 'failed') => void;
  /** Every JSON record the process prints. */
  readonly onRecord: (record: Record<string, unknown>, msg: string) => void;
  readonly onExit?: () => void;
  /** Logged, with the reason and delay, each time it stops unasked. */
  readonly stoppedMsg: string;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/**
 * Runs one process while it is wanted, so the agent itself loads no Firestore
 * or Storage client. One that exits while wanted is restarted with a doubling
 * delay.
 */
export class ChildSupervisor {
  private process: ChildAgent | undefined;
  private failures = 0;
  private nextStartAt = 0;
  private startedAt = 0;

  constructor(private readonly deps: ChildSupervisorDeps) {}

  tick(): void {
    const { deps } = this;
    if (!deps.wanted()) {
      this.process?.stop();
      this.failures = 0;
      this.nextStartAt = 0;
      if (!this.process) deps.onState('off');
      return;
    }
    if (this.process || deps.now() < this.nextStartAt) return;
    let started: ChildAgent;
    try {
      started = deps.start();
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error));
      return;
    }
    this.process = started;
    this.startedAt = deps.now();
    deps.onState('running');
    started.onLine((line) => {
      if (this.process === started) this.line(line);
    });
    started.onExit(() => {
      if (this.process !== started) return;
      this.process = undefined;
      deps.onExit?.();
      // One that ran for a while had recovered: its delay starts over.
      if (deps.now() - this.startedAt >= SHARE_RETRY_MAX_MS) this.failures = 0;
      if (deps.wanted()) this.failed('exited');
      else deps.onState('off');
    });
  }

  stop(): void {
    this.process?.stop();
  }

  /** False when it is not running. */
  protected send(line: string): boolean {
    this.process?.send?.(line);
    return this.process !== undefined;
  }

  private failed(reason: string): void {
    this.failures += 1;
    const delay = Math.min(
      SHARE_RETRY_INITIAL_MS * 2 ** (this.failures - 1),
      SHARE_RETRY_MAX_MS,
    );
    this.nextStartAt = this.deps.now() + delay;
    this.deps.onState('failed');
    this.deps.log({
      level: 'error',
      msg: this.deps.stoppedMsg,
      reason,
      retryInMs: delay,
    });
  }

  private line(line: string): void {
    let record: Record<string, unknown> | undefined;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    const msg = record?.['msg'];
    if (record && typeof msg === 'string') this.deps.onRecord(record, msg);
  }
}

/** Passes on a record the process printed for the agent's own log. */
export function logChildRecord(
  log: DeliveryLog,
  record: Record<string, unknown>,
  msg: string,
): void {
  const level = record['level'];
  log({
    ...record,
    level: level === 'warn' || level === 'error' ? level : 'info',
    msg,
  });
}
