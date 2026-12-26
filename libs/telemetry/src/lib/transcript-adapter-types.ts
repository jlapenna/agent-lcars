import { type SessionStopFailureReason } from './session-attention';
import { SessionAgent, SessionSummary } from './types';

/** One transcript being reduced, a line at a time. */
export interface TranscriptReduction {
  push(line: string): void;
  /** The summary so far. The next `push` may change the returned objects. */
  read(): SessionSummary[];
  /** The lines so far rule out a summary, whatever follows. */
  rejected?(): boolean;
}

/** Contract implemented by each supported transcript format. */
export interface TranscriptAdapter {
  agent: SessionAgent;
  detect(firstLines: string[], filePath: string): boolean;
  /** Starts a reduction that is fed while its session still runs. */
  open(filePath?: string): TranscriptReduction;
  /**
   * Lines are intentionally iterable rather than an array. The host watcher
   * can then stream a large JSONL transcript through a reducer without first
   * materializing an array of every line alongside the file contents.
   */
  reduce(lines: Iterable<string>, filePath?: string): SessionSummary[];
  /**
   * Passes the lines through and tells, once they are consumed, why the last
   * turn failed. Only for a harness whose failed-turn hook can be lost
   * (docs/hooks-telemetry-design.md §4.8).
   */
  watchTurnFailure?(lines: Iterable<string>): TurnFailureWatch;
}

export interface TurnFailureWatch {
  readonly lines: Iterable<string>;
  readonly reason: () => SessionStopFailureReason | undefined;
}

export function reduceLines(
  reduction: TranscriptReduction,
  lines: Iterable<string>,
): SessionSummary[] {
  for (const line of lines) {
    reduction.push(line);
    if (reduction.rejected?.()) return [];
  }
  return reduction.read();
}

/** Completes an adapter whose whole-transcript form is its incremental one. */
export function transcriptAdapter(
  adapter: Omit<TranscriptAdapter, 'reduce'>,
): TranscriptAdapter {
  return {
    ...adapter,
    reduce: (lines, filePath) => reduceLines(adapter.open(filePath), lines),
  };
}
