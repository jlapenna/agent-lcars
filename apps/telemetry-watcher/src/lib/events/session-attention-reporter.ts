import * as fs from 'node:fs';

import { asRecord, isClaudeSubagentSessionId } from '@agent-lcars/telemetry';
import {
  agentEventSessionIdSchema,
  type SessionAttention,
} from '@agent-lcars/work';

import { writeJsonAtomic } from '../atomic-file';
import type { HerdrCoreAnswer } from '../hook/herdr-pane';
import type { HookSessionState } from '../hook/hook-state';
import type { DeliveryLog } from './delivery-agent';
import type { DeliveryMetrics } from './metrics';
import type { ForwardResult } from './subscribe-forwarder';
import type { TargetCheck } from './terminal-target';

/**
 * Reports which of this host's sessions wait on their operator, so the
 * Console can list them in the Inbox (docs/lifecycle-systems.md, "Session
 * attention").
 *
 * herdr-core already decides this for the terminal a session runs in:
 * `blocked` is an approval or question dialog, and `done` is a finished turn
 * nobody has looked at (looking at the terminal turns it into `idle`). The
 * reporter reads that status after the same identity check a delivery makes
 * and reports the state, not its transitions: `blocked`, `waiting` or `none`.
 *
 * What it last reported is kept in a small file, so a restart neither
 * repeats a report nor strands a wait: a remembered session is looked at on
 * every tick, however old its hook state, until it reports `none`. A wait
 * that stands is confirmed by sending it again, because LCARS stops listing
 * one its host has gone quiet about.
 */
export const ATTENTION_SETTLE_MS = 10_000;
/** How often a standing wait is confirmed. LCARS lists a wait for
 * forty-five minutes after its last confirmation. */
export const ATTENTION_CONFIRM_MS = 15 * 60_000;
export const ATTENTION_RETRY_INITIAL_MS = 5_000;
export const ATTENTION_RETRY_MAX_MS = 5 * 60_000;
export const SESSION_ATTENTION_FILE = 'session-attention.json';

export const SESSION_ATTENTION_OUTCOMES = [
  'reported',
  /** Will be tried again. */
  'retried',
  /** LCARS refused it; not tried again until the attention changes. */
  'rejected',
] as const;
export type SessionAttentionOutcome =
  (typeof SESSION_ATTENTION_OUTCOMES)[number];

/** What stands in LCARS for a session, as far as this host knows. */
export interface ReportedAttention {
  readonly attention: Exclude<SessionAttention, 'none'>;
  /** When the session entered the state, as reported. */
  readonly since: string;
  /** When LCARS last took the report or its confirmation. */
  readonly reportedAt: string;
  /** LCARS refused the report: nothing stands there to clear. */
  readonly rejected?: true;
}

export interface SessionAttentionStore {
  readonly entries: Map<string, ReportedAttention>;
  save(): void;
}

function isReportedAttention(value: unknown): value is ReportedAttention {
  const record = asRecord(value);
  return (
    record !== undefined &&
    (record['attention'] === 'blocked' || record['attention'] === 'waiting') &&
    typeof record['since'] === 'string' &&
    Number.isFinite(Date.parse(record['since'])) &&
    typeof record['reportedAt'] === 'string' &&
    Number.isFinite(Date.parse(record['reportedAt'])) &&
    (record['rejected'] === undefined || record['rejected'] === true)
  );
}

/** The reports this host made, in an owner-only file. A missing or
 * unreadable file starts empty: a wait still showing is reported again, and
 * one LCARS still holds for a vanished session ages out of the Inbox. */
export function fileSessionAttentionStore(
  filePath: string,
): SessionAttentionStore {
  const entries = new Map<string, ReportedAttention>();
  try {
    const parsed = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    for (const [sessionId, value] of Object.entries(
      asRecord(parsed?.['sessions']) ?? {},
    )) {
      if (
        agentEventSessionIdSchema.safeParse(sessionId).success &&
        isReportedAttention(value)
      )
        entries.set(sessionId, value);
    }
  } catch {
    // Start empty.
  }
  return {
    entries,
    save: () =>
      writeJsonAtomic(filePath, {
        version: 1,
        sessions: Object.fromEntries(entries),
      }),
  };
}

/** herdr-core's own reading of a terminal as an attention, with the time
 * the status began when herdr-core gives one. `undefined` is no answer. */
export function attentionFromTerminal(
  terminal: unknown,
): { attention: SessionAttention; sinceMs?: number } | undefined {
  const record = asRecord(terminal);
  if (!record) return undefined;
  if (record['state'] !== 'live') return { attention: 'none' };
  const status = asRecord(record['status'])?.['state'];
  const statusMs = record['status_ms'];
  const sinceMs =
    typeof statusMs === 'number' && Number.isFinite(statusMs) && statusMs > 0
      ? statusMs
      : undefined;
  if (status === 'blocked') return { attention: 'blocked', sinceMs };
  // A worker's parent session reads its result; only a dialog needs a person.
  const root = record['parent'] === null || record['parent'] === undefined;
  return root && (status === 'done' || status === 'error')
    ? { attention: 'waiting', sinceMs }
    : { attention: 'none' };
}

export interface SessionAttentionReporterDeps {
  /** Recently updated hook states on this host. */
  readonly listSessions: () => readonly HookSessionState[];
  /** One session's hook state, whatever its age. */
  readonly readSession: (sessionId: string) => HookSessionState | undefined;
  readonly checkTarget: (sessionId: string) => Promise<TargetCheck>;
  /** herdr-core's `terminal.get` for a local address. */
  readonly getTerminal: (address: string) => Promise<HerdrCoreAnswer>;
  readonly report: (
    sessionId: string,
    attention: SessionAttention,
    occurredAt: string,
  ) => Promise<ForwardResult<{ readonly recorded: boolean }>>;
  readonly store: SessionAttentionStore;
  readonly metrics: Pick<DeliveryMetrics, 'countSessionAttention'>;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

interface Candidate {
  readonly attention: SessionAttention;
  /** When this reporter first saw it. */
  readonly seenAt: number;
  /** When the state began, for the report. */
  readonly sinceMs: number;
}

interface Wanted {
  readonly attention: SessionAttention;
  readonly occurredAt: string;
  attempts: number;
  nextAttemptAt: number;
}

export class SessionAttentionReporter {
  private readonly candidates = new Map<string, Candidate>();
  private readonly wanted = new Map<string, Wanted>();
  /** Sessions whose terminal was found gone, by the hook state that was
   * current then. Most of a day's sessions are long over, and a terminal
   * cannot come back to one without a new hook event. */
  private readonly gone = new Map<string, string>();
  private running = false;

  constructor(private readonly deps: SessionAttentionReporterDeps) {}

  /** One look at every recent or remembered session, then due reports are
   * sent. A tick that starts while the last one runs does nothing. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.observe();
      await this.send();
    } finally {
      this.running = false;
    }
  }

  private async observed(
    state: HookSessionState | undefined,
  ): Promise<{ attention: SessionAttention; sinceMs?: number } | undefined> {
    if (!state || state.lastKind === 'end') return { attention: 'none' };
    // A subagent shares its parent's terminal: the dialog is the parent's.
    if (isClaudeSubagentSessionId(state.sessionId))
      return { attention: 'none' };
    if (
      state.runtime !== 'codex' &&
      (!state.herdrPaneId || !state.herdrForeground)
    )
      return { attention: 'none' };
    if (this.gone.get(state.sessionId) === state.updatedAt)
      return { attention: 'none' };
    const check = await this.deps.checkTarget(state.sessionId);
    if (check.kind === 'unavailable') return undefined;
    if (check.kind === 'gone') {
      this.gone.set(state.sessionId, state.updatedAt);
      return { attention: 'none' };
    }
    this.gone.delete(state.sessionId);
    const answer = await this.deps.getTerminal(check.address);
    // Only herdr-core's own word that the terminal is gone clears a wait; a
    // core that does not answer (restarting, say) leaves what stands.
    if (!answer.ok)
      return answer.error === 'not_found' || answer.error === 'finished'
        ? { attention: 'none' }
        : undefined;
    return attentionFromTerminal(answer.result);
  }

  private async observe(): Promise<void> {
    const now = this.deps.now();
    const states = new Map<string, HookSessionState | undefined>();
    for (const state of this.deps.listSessions()) {
      if (agentEventSessionIdSchema.safeParse(state.sessionId).success)
        states.set(state.sessionId, state);
    }
    for (const sessionId of this.deps.store.entries.keys()) {
      if (!states.has(sessionId))
        states.set(sessionId, this.deps.readSession(sessionId));
    }
    for (const [sessionId, state] of states) {
      const seen = await this.observed(state);
      // Unanswered: what was last seen stands until herdr-core answers.
      if (!seen) continue;
      const previous = this.candidates.get(sessionId);
      const candidate: Candidate =
        previous?.attention === seen.attention
          ? previous
          : {
              attention: seen.attention,
              seenAt: now,
              sinceMs:
                seen.sinceMs !== undefined && seen.sinceMs <= now
                  ? seen.sinceMs
                  : now,
            };
      if (candidate !== previous) {
        this.candidates.set(sessionId, candidate);
        this.wanted.delete(sessionId);
      }
      const stands = this.deps.store.entries.get(sessionId);
      if ((stands?.attention ?? 'none') === candidate.attention) {
        const confirm =
          stands !== undefined &&
          !stands.rejected &&
          now - Date.parse(stands.reportedAt) >= ATTENTION_CONFIRM_MS;
        if (!confirm) this.wanted.delete(sessionId);
        else if (!this.wanted.has(sessionId))
          this.wanted.set(sessionId, {
            attention: stands.attention,
            occurredAt: stands.since,
            attempts: 0,
            nextAttemptAt: now,
          });
        continue;
      }
      if (candidate.attention === 'none' && stands?.rejected) {
        // LCARS never took the wait, so there is nothing there to clear.
        this.deps.store.entries.delete(sessionId);
        this.deps.store.save();
        continue;
      }
      if (
        candidate.attention !== 'none' &&
        now - candidate.seenAt < ATTENTION_SETTLE_MS
      )
        continue;
      if (!this.wanted.has(sessionId))
        this.wanted.set(sessionId, {
          attention: candidate.attention,
          occurredAt: new Date(candidate.sinceMs).toISOString(),
          attempts: 0,
          nextAttemptAt: now,
        });
    }
    for (const sessionId of this.candidates.keys()) {
      if (!states.has(sessionId)) this.candidates.delete(sessionId);
    }
    for (const sessionId of this.gone.keys()) {
      if (!states.has(sessionId)) this.gone.delete(sessionId);
    }
  }

  private settle(
    sessionId: string,
    want: Wanted,
    outcome: 'reported' | 'rejected',
  ): void {
    this.wanted.delete(sessionId);
    if (want.attention === 'none') this.deps.store.entries.delete(sessionId);
    else
      this.deps.store.entries.set(sessionId, {
        attention: want.attention,
        since: want.occurredAt,
        reportedAt: new Date(this.deps.now()).toISOString(),
        ...(outcome === 'rejected' && { rejected: true as const }),
      });
    this.deps.store.save();
    this.deps.metrics.countSessionAttention(want.attention, outcome);
  }

  private async send(): Promise<void> {
    for (const [sessionId, want] of [...this.wanted]) {
      if (want.nextAttemptAt > this.deps.now()) continue;
      const result = await this.deps.report(
        sessionId,
        want.attention,
        want.occurredAt,
      );
      if (result.ok) {
        this.settle(sessionId, want, 'reported');
        this.deps.log({
          level: 'info',
          msg: 'session attention reported',
          sessionId,
          attention: want.attention,
        });
        continue;
      }
      if (!result.retryable) {
        // LCARS will not take it (the session has no telemetry, say);
        // retrying cannot change that.
        this.settle(sessionId, want, 'rejected');
        this.deps.log({
          level: 'warn',
          msg: 'session attention rejected',
          sessionId,
          attention: want.attention,
          error: result.error,
        });
        continue;
      }
      want.attempts += 1;
      const delay = Math.min(
        ATTENTION_RETRY_INITIAL_MS * 2 ** (want.attempts - 1),
        ATTENTION_RETRY_MAX_MS,
      );
      want.nextAttemptAt = this.deps.now() + delay;
      this.deps.metrics.countSessionAttention(want.attention, 'retried');
      this.deps.log({
        level: 'warn',
        msg: 'session attention report failed; retrying',
        sessionId,
        attention: want.attention,
        error: result.error,
        retryInMs: delay,
      });
    }
  }
}
