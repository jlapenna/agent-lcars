import * as fs from 'node:fs';

import {
  asRecord,
  DISPLAY_BLOCKED_THRESHOLD_MS,
  HARNESS_ATTENTION,
  isClaudeSubagentSessionId,
} from '@agent-lcars/telemetry';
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
import type { TerminalLook } from './terminal-status';
import type { TargetCheck } from './terminal-target';

/**
 * Reports which of this host's sessions are blocked on a dialog, so the
 * Console can list them in the Inbox (docs/lifecycle-systems.md, "Session
 * attention").
 *
 * herdr-core already decides this for the terminal a session runs in:
 * `blocked` is an approval or question dialog. Any other status, a session at
 * its prompt included, needs nobody. The reporter reads that status after the
 * same identity check a delivery makes and reports the state, not its
 * transitions: `blocked` or `none`.
 * A session with no terminal is read from its hooks instead, where they report
 * every closed prompt too ({@link attentionFromHooks}).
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
/** How long after it was sent an unanswered report can still reach LCARS:
 * the five minutes its platform allows a request, and a margin. */
export const ATTENTION_LATE_REPORT_MS = 5.5 * 60_000;
/** A clear that follows an unanswered report is first sent again this long
 * after it. */
export const ATTENTION_RECLEAR_MS = 60_000;
export const SESSION_ATTENTION_FILE = 'session-attention.json';

/** A wait LCARS holds for a session, as far as this host knows. A session
 * with no entry has none there. */
export interface ReportedAttention {
  /** `waiting` is a finished turn an older agent reported. It is never
   * reported now, and is cleared or replaced on the next look. */
  readonly attention: 'blocked' | 'waiting';
  /** When the session entered the state, as reported. */
  readonly since: string;
  /** When LCARS last took the report or its confirmation. */
  readonly reportedAt: string;
  /** The terminal the report named. */
  readonly terminal?: string;
  /** A report of it, or the clearing of it, got no answer: LCARS may or may
   * not hold it, so the session's state is sent again whatever it is. */
  readonly uncertain?: true;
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
    (record['terminal'] === undefined ||
      typeof record['terminal'] === 'string') &&
    (record['uncertain'] === undefined || record['uncertain'] === true)
  );
}

/** The waits this host reported, in an owner-only file. A missing or
 * unreadable file starts empty: a wait still showing is reported again, and
 * one LCARS still holds for a vanished session stops being listed once it
 * goes unconfirmed. */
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
  // Only a dialog needs a person: a session at its prompt, read or unread,
  // does not.
  return status === 'blocked'
    ? { attention: 'blocked', sinceMs }
    : { attention: 'none' };
}

/** The attention a session's own hooks give when no terminal shows it. A
 * harness that can close a prompt without a hook would leave a wait standing,
 * and so would a server that was killed, which the time limit ends. */
export function attentionFromHooks(
  state: HookSessionState,
  now: number,
): { attention: SessionAttention; sinceMs?: number } {
  const since = Date.parse(state.blocked?.at ?? '');
  return state.herdrPaneResolved &&
    state.lastKind === 'blocked' &&
    state.runtime !== undefined &&
    HARNESS_ATTENTION[state.runtime].answered === 'event' &&
    now - since <= DISPLAY_BLOCKED_THRESHOLD_MS
    ? { attention: 'blocked', sinceMs: since }
    : { attention: 'none' };
}

/** The attention of a question the session asked without stopping for it. No
 * dialog shows it, so it stands whatever a live terminal says, for as long as
 * the Console shows a block. */
export function attentionFromOpenQuestion(
  state: HookSessionState,
  now: number,
): { attention: SessionAttention; sinceMs?: number } {
  const since = Date.parse(state.openQuestionAt ?? '');
  return now - since <= DISPLAY_BLOCKED_THRESHOLD_MS
    ? { attention: 'blocked', sinceMs: since }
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
  /** Records what the terminal shows and the session's hooks did not
   * report. It never fails a look. */
  readonly onLook?: (
    session: HookSessionState,
    look: TerminalLook,
  ) => Promise<void>;
  readonly report: (
    sessionId: string,
    attention: SessionAttention,
    occurredAt: string,
    terminal?: string,
  ) => Promise<ForwardResult<{ readonly recorded: boolean }>>;
  readonly store: SessionAttentionStore;
  readonly metrics: Pick<
    DeliveryMetrics,
    'countSessionAttention' | 'sessionAttentionWaiting'
  >;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

interface Candidate {
  readonly attention: SessionAttention;
  /** When this reporter first saw it. */
  readonly seenAt: number;
  /** When herdr-core says the status began, when it says. A later time with
   * the same attention is a new wait: the next dialog. */
  readonly herdrSinceMs?: number;
  /** When the state began, for the report. */
  readonly sinceMs: number;
}

/** One report to make. */
interface Report {
  readonly attention: SessionAttention;
  readonly occurredAt: string;
  /** The terminal the session was just found in, for a wait. */
  readonly terminal?: string;
}

interface Wanted extends Report {
  attempts: number;
  nextAttemptAt: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** LCARS answered about the session itself and will not take the wait.
 * Anything else (no answer, an identity or routing failure, an outage) says
 * nothing about the session and is tried again. */
function refusedTheWait(
  result: Extract<ForwardResult<unknown>, { ok: false }>,
): boolean {
  return result.error === 'forbidden' || result.error === 'invalid-request';
}

export class SessionAttentionReporter {
  private readonly candidates = new Map<string, Candidate>();
  private readonly wanted = new Map<string, Wanted>();
  /** The wait LCARS refused for a session, as the look that found it; not
   * sent again until the session waits on something else. A restart forgets
   * it and asks once more, and so does the first telemetry delivery of a
   * session whose wait was sent before any (`undelivered`): LCARS refuses
   * a session it has no telemetry for. */
  private readonly refused = new Map<
    string,
    { readonly candidate: Candidate; readonly undelivered: boolean }
  >();
  /** When a wait report for a session last failed without a refusal. LCARS
   * may still take it, for as long as {@link ATTENTION_LATE_REPORT_MS}. */
  private readonly unanswered = new Map<string, number>();
  /** Clears to send again, because a report that got no answer may reach
   * LCARS after them. Kept in memory only. */
  private readonly reclears = new Map<
    string,
    { readonly occurredAt: string; readonly due: number[] }
  >();
  /** Sessions whose terminal was found gone, by the hook state that was
   * current then. Most of a day's sessions are long over, and a terminal
   * cannot come back to one without a new hook event. */
  private readonly gone = new Map<string, string>();
  private running = false;

  constructor(private readonly deps: SessionAttentionReporterDeps) {
    this.publishWaiting();
  }

  /** The waits LCARS took and has not been told are over. */
  private publishWaiting(): void {
    const waiting = { blocked: 0 };
    for (const entry of this.deps.store.entries.values())
      if (!entry.uncertain && entry.attention === 'blocked')
        waiting.blocked += 1;
    this.deps.metrics.sessionAttentionWaiting = waiting;
  }

  /** One look at every recent or remembered session, then due reports are
   * sent. A tick that starts while the last one runs does nothing. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.observe();
      await this.send();
      this.publishWaiting();
    } finally {
      this.running = false;
    }
  }

  private async observed(
    state: HookSessionState | undefined,
  ): Promise<
    | { attention: SessionAttention; sinceMs?: number; terminal?: string }
    | undefined
  > {
    if (!state || state.lastKind === 'end') return { attention: 'none' };
    // The host's allowlist covers what a terminal shows too.
    if (state.outsideAt) return { attention: 'none' };
    // A subagent shares its parent's terminal: the dialog is the parent's.
    if (isClaudeSubagentSessionId(state.sessionId))
      return { attention: 'none' };
    if (
      state.runtime !== 'codex' &&
      (!state.herdrPaneId || !state.herdrForeground)
    )
      return attentionFromHooks(state, this.deps.now());
    if (this.gone.get(state.sessionId) === state.updatedAt)
      return { attention: 'none' };
    const check = await this.deps.checkTarget(state.sessionId);
    if (check.kind === 'unavailable') {
      if (check.reason === 'codex-not-visible')
        await this.deps.onLook?.(state, { kind: 'not-visible' });
      return undefined;
    }
    if (check.kind === 'gone') {
      // A block this look ends stays in the hook state until its end is
      // recorded, which can fail, so it is looked at again until then.
      if (state.lastKind !== 'blocked' && !state.openQuestionAt)
        this.gone.set(state.sessionId, state.updatedAt);
      if (
        check.reason === 'terminal-gone' ||
        check.reason === 'foreground-changed'
      )
        await this.deps.onLook?.(state, { kind: 'gone' });
      return { attention: 'none' };
    }
    this.gone.delete(state.sessionId);
    const open = attentionFromOpenQuestion(state, this.deps.now());
    if (!check.address) return open;
    const answer = await this.deps.getTerminal(check.address);
    // Only herdr-core's own word that the terminal is gone clears a wait; a
    // core that does not answer (restarting, say) leaves what stands.
    if (!answer.ok)
      return answer.error === 'not_found' || answer.error === 'finished'
        ? { attention: 'none' }
        : undefined;
    await this.deps.onLook?.(state, {
      kind: 'live',
      address: check.address,
      terminal: answer.result,
    });
    const read = attentionFromTerminal(answer.result);
    if (!read) return undefined;
    const live = asRecord(answer.result)?.['state'] === 'live';
    return {
      ...(read.attention === 'none' && live ? open : read),
      terminal: check.address,
    };
  }

  /** What to tell LCARS about a session now, if anything. */
  private plan(
    sessionId: string,
    candidate: Candidate,
    now: number,
    terminal: string | undefined,
  ): Report | undefined {
    const held = this.deps.store.entries.get(sessionId);
    if (candidate.attention === 'none') {
      this.refused.delete(sessionId);
      return held && { attention: 'none', occurredAt: iso(candidate.sinceMs) };
    }
    const sameAsHeld =
      held !== undefined &&
      held.attention === candidate.attention &&
      !(
        candidate.herdrSinceMs !== undefined &&
        candidate.herdrSinceMs > Date.parse(held.since)
      );
    // A new wait must hold before it is reported; one LCARS already holds
    // needs no second look.
    if (!sameAsHeld && now - candidate.seenAt < ATTENTION_SETTLE_MS)
      return undefined;
    const report: Report = {
      attention: candidate.attention,
      // A wait LCARS holds keeps the time it was reported with: that time
      // is what a snooze and a sent notification are bound to.
      occurredAt: sameAsHeld ? held.since : iso(candidate.sinceMs),
      ...(terminal !== undefined && { terminal }),
    };
    if (this.refused.get(sessionId)?.candidate === candidate)
      // LCARS will not take this wait; an older one it holds is now wrong.
      return held && { attention: 'none', occurredAt: iso(now) };
    if (
      sameAsHeld &&
      !held.uncertain &&
      // LCARS opens the terminal it was told: a session that moved is
      // confirmed at once, with where it is now.
      held.terminal === terminal &&
      now - Date.parse(held.reportedAt) < ATTENTION_CONFIRM_MS
    )
      return undefined;
    return report;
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
      const herdrSinceMs =
        seen.sinceMs !== undefined && seen.sinceMs <= now
          ? seen.sinceMs
          : undefined;
      const previous = this.candidates.get(sessionId);
      const candidate: Candidate =
        previous?.attention === seen.attention &&
        (herdrSinceMs === undefined || previous.herdrSinceMs === herdrSinceMs)
          ? previous
          : {
              attention: seen.attention,
              seenAt: now,
              ...(herdrSinceMs !== undefined && { herdrSinceMs }),
              // A wait seen after the session needed nobody begins after
              // that, whatever time herdr-core gives its status: a clear
              // sent for that moment must never read as newer than it.
              sinceMs:
                previous?.attention === 'none' && seen.attention !== 'none'
                  ? Math.max(herdrSinceMs ?? now, previous.sinceMs + 1)
                  : (herdrSinceMs ?? now),
            };
      this.candidates.set(sessionId, candidate);
      // Its telemetry has arrived since LCARS refused it for having none.
      if (
        this.refused.get(sessionId)?.undelivered &&
        state?.lastDeliveredAt !== undefined
      )
        this.refused.delete(sessionId);
      const report = this.plan(sessionId, candidate, now, seen.terminal);
      const want = this.wanted.get(sessionId);
      if (!report) this.wanted.delete(sessionId);
      else if (
        want?.attention !== report.attention ||
        // A clear keeps the time it was first wanted with.
        (report.attention !== 'none' &&
          (want.occurredAt !== report.occurredAt ||
            want.terminal !== report.terminal))
      )
        this.wanted.set(sessionId, {
          ...report,
          attempts: 0,
          nextAttemptAt: now,
        });
    }
    for (const known of [this.candidates, this.gone, this.refused]) {
      for (const sessionId of known.keys()) {
        if (!states.has(sessionId)) known.delete(sessionId);
      }
    }
  }

  /** Sends again the clears that are due. Nothing is retried or recorded:
   * LCARS holds what it held, and a later repeat or the wait going
   * unconfirmed removes what this one did not. */
  private async reclear(): Promise<void> {
    const now = this.deps.now();
    for (const [sessionId, reclear] of [...this.reclears]) {
      if ((reclear.due[0] ?? Infinity) > now) continue;
      reclear.due.shift();
      if (reclear.due.length === 0) this.reclears.delete(sessionId);
      // LCARS ignores a clear older than the wait it holds. One this host
      // holds that is no newer would be removed, so the clear is dropped.
      const held = this.deps.store.entries.get(sessionId);
      if (held && Date.parse(held.since) <= Date.parse(reclear.occurredAt)) {
        this.reclears.delete(sessionId);
        continue;
      }
      const result = await this.deps.report(
        sessionId,
        'none',
        reclear.occurredAt,
      );
      this.deps.log({
        level: result.ok ? 'info' : 'warn',
        msg: 'session attention cleared again',
        sessionId,
        ...(!result.ok && { error: result.error }),
      });
    }
    for (const [sessionId, at] of this.unanswered) {
      if (now - at >= ATTENTION_LATE_REPORT_MS)
        this.unanswered.delete(sessionId);
    }
  }

  private async send(): Promise<void> {
    await this.reclear();
    const { entries } = this.deps.store;
    for (const [sessionId, want] of [...this.wanted]) {
      if (want.nextAttemptAt > this.deps.now()) continue;
      const before = entries.get(sessionId);
      const sentAt = this.deps.now();
      // Read before the request: a first delivery made while LCARS answers
      // must not make a refusal for having no telemetry look final.
      const undelivered =
        this.deps.readSession(sessionId)?.lastDeliveredAt === undefined;
      if (want.attention !== 'none') {
        // LCARS may hold it from the moment it is sent, answer or not.
        entries.set(sessionId, {
          attention: want.attention,
          since: want.occurredAt,
          reportedAt: before?.reportedAt ?? iso(this.deps.now()),
          ...(want.terminal !== undefined && { terminal: want.terminal }),
          uncertain: true,
        });
        this.deps.store.save();
      }
      const result = await this.deps.report(
        sessionId,
        want.attention,
        want.occurredAt,
        want.terminal,
      );
      if (result.ok) {
        this.wanted.delete(sessionId);
        if (want.attention === 'none') {
          entries.delete(sessionId);
          // A report that got no answer may still land, after this clear.
          const unansweredAt = this.unanswered.get(sessionId);
          this.unanswered.delete(sessionId);
          const now = this.deps.now();
          if (unansweredAt !== undefined) {
            const due = [
              now + ATTENTION_RECLEAR_MS,
              unansweredAt + ATTENTION_LATE_REPORT_MS,
            ]
              .filter((at) => at > now)
              .sort((a, b) => a - b);
            if (due.length > 0)
              this.reclears.set(sessionId, {
                occurredAt: want.occurredAt,
                due,
              });
          }
        } else
          entries.set(sessionId, {
            attention: want.attention,
            since: want.occurredAt,
            reportedAt: iso(this.deps.now()),
            ...(want.terminal !== undefined && { terminal: want.terminal }),
          });
        this.deps.store.save();
        this.deps.metrics.countSessionAttention(want.attention, 'reported');
        this.deps.log({
          level: 'info',
          msg: 'session attention reported',
          sessionId,
          attention: want.attention,
        });
        continue;
      }
      if (want.attention !== 'none' && refusedTheWait(result)) {
        // The session has no telemetry, say; asking again cannot change
        // that. LCARS took nothing, so it holds what it held before.
        this.wanted.delete(sessionId);
        const refused = this.candidates.get(sessionId);
        if (refused)
          this.refused.set(sessionId, { candidate: refused, undelivered });
        if (before) entries.set(sessionId, before);
        else entries.delete(sessionId);
        this.deps.store.save();
        this.deps.metrics.countSessionAttention(want.attention, 'rejected');
        this.deps.log({
          level: 'warn',
          msg: 'session attention rejected',
          sessionId,
          attention: want.attention,
          error: result.error,
        });
        continue;
      }
      if (want.attention === 'none' && before && !before.uncertain) {
        // LCARS may have cleared it before the answer was lost.
        entries.set(sessionId, { ...before, uncertain: true });
        this.deps.store.save();
      }
      // LCARS may yet take, or have taken, a wait it did not accept or
      // refuse in its answer.
      if (want.attention !== 'none') this.unanswered.set(sessionId, sentAt);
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
