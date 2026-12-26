import { type SessionStopFailureReason } from './session-attention';
import { SessionAgent, SessionSummary } from './types';

/** Contract implemented by each supported transcript format. */
export interface TranscriptAdapter {
  agent: SessionAgent;
  detect(firstLines: string[], filePath: string): boolean;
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
