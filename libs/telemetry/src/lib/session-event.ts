import {
  type SessionBlockReason,
  type SessionStopFailureReason,
} from './session-attention';
import {
  type SessionAgent,
  type SessionLiveness,
  type SessionRepository,
  type SessionSummary,
} from './types';

/**
 * One hook-sourced observation of a coding-agent session, spooled by the
 * `lcars hook` client (apps/telemetry-watcher) and written by `lcars hook
 * flush` as the same `SessionDoc` shape `runner finalize` writes (see
 * `session-event-write.ts` and docs/hooks-telemetry-design.md), so nothing
 * downstream of Firestore changes.
 */
export const SESSION_EVENT_KINDS = [
  'start',
  'prompt',
  'tool',
  'stop',
  'stop-failed',
  'blocked',
  'end',
  'heartbeat',
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

/** Which runtime hook produced the event, for provenance on the stored doc
 * (`SessionObserver`) and for debugging a client/runtime version skew. */
export interface SessionEventRuntime {
  /** `claude-code`, `codex`, `opencode`, `antigravity`: the agent whose hook fired. */
  name: SessionAgent;
  /** The runtime's own hook event name (`PostToolUse`, `session.idle`...). */
  hookEvent?: string;
  /** Version of the `lcars` client bundle that produced the event. */
  clientVersion?: string;
}

/** Present only for dispatched (QueueExecutor) runs; mirrors
 * `BuildSessionDocOptions`'s issue-agent fields. */
export interface SessionEventRunnerContext {
  runId: string;
  intentId?: string;
  issueNumber?: number;
  repo: SessionRepository;
}

export interface SessionEventV1 {
  version: 1;
  /** Client-generated, unique per event; the dedupe key. */
  eventId: string;
  /** Per-session monotonic counter kept in the client's state file. The
   * console drops an event whose `seq` does not exceed the stored one for
   * the same `host`, so a slow flusher can never regress a doc. */
  seq: number;
  occurredAt: string;
  host: string;
  agent: SessionAgent;
  sessionId: string;
  kind: SessionEventKind;
  runtime: SessionEventRuntime;
  /** Summary-only reducer output, exactly `SessionSummary`. Optional so a
   * lifecycle-only event (an `end` after the transcript is gone) can still
   * be applied on top of the stored doc. */
  summary?: SessionSummary;
  /** The `summary` only says that the session exists: it works where nothing
   * else about it may be reported. It counts only while nothing is stored. */
  introduces?: true;
  /** A definite terminal observation carried by a summary-less event, which
   * has no summary to hold it: `paneId` replaces the stored pane, absent
   * clears it. Omitted when the hook observed nothing. */
  herdrPane?: { paneId?: string };
  /** What the session waits on, and what it asks: kind `blocked`, or another
   * kind while a question that did not stop the session is open. `standing`
   * says the recorded block, and what it asks, still holds. `since` is
   * given for an open question, and for a block shown above one. */
  blocked?: {
    reason: SessionBlockReason;
    ask?: string;
    standing?: true;
    since?: string;
  };
  /** Kind `stop-failed`, or an `end` recorded before the failure was. */
  stopFailure?: { reason: SessionStopFailureReason };
  runner?: SessionEventRunnerContext;
}

/** Liveness the event asserts (docs/hooks-telemetry-design.md §4.3). A
 * missed `end` ages out through `displayLiveness`, so nothing here needs
 * a `stale` branch. */
export function livenessForSessionEvent(
  kind: SessionEventKind,
): SessionLiveness {
  switch (kind) {
    case 'stop':
    case 'stop-failed':
      return 'idle';
    case 'blocked':
      return 'blocked';
    case 'end':
      return 'ended';
    default:
      return 'live';
  }
}
