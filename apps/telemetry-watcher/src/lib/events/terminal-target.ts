import {
  asRecord,
  HARNESS_CONTEXT,
  HARNESS_TERMINAL,
  HARNESS_TRANSCRIPT,
  isClaudeSubagentSessionId,
} from '@agent-lcars/telemetry';

import type { HerdrCoreAnswer } from '../hook/herdr-pane';
import { HOOK_RUNTIMES, type HookRuntime } from '../hook/hook-payload';
import { type HookSessionState, lastEventMs } from '../hook/hook-state';

/** herdr-core names a terminal's program as session documents do. */
const QUEUING_APPS: ReadonlySet<unknown> = new Set(
  HOOK_RUNTIMES.filter(
    (runtime) => HARNESS_TERMINAL[runtime].acceptsInputWhileWorking,
  ).map((runtime) => HARNESS_TRANSCRIPT[runtime].agent),
);

/** Addressed by its thread rather than by a recorded terminal. */
export function isCodexThread(runtime: HookRuntime | undefined): boolean {
  return (
    runtime !== undefined &&
    HARNESS_TERMINAL[runtime].addressedBy === 'codex-thread'
  );
}

/**
 * Whether a notice can be typed into a session's herdr-core terminal now.
 *
 * The session's identity comes from LCARS's own hook state on this host, not
 * from the terminal: the hook records the terminal it found the session in
 * and that terminal's foreground process, which is the session's own process
 * (an ancestor of the hook), identified by boot and start time so a reused
 * PID never matches. A terminal outlives its session, and a dead session
 * reads as idle in telemetry for up to ten minutes, so only the terminal's
 * current foreground process is trusted: it must be exactly that process.
 * One process serves several conversations, so a matching foreground is
 * not yet the session: the session must also be the newest reporter from
 * that pane, or another conversation holds it and the notice would be
 * typed there.
 *
 * - `ready`: the terminal runs the session, which waits at its prompt.
 * - `busy`: mid-turn or blocked; only verified working harnesses accept input.
 * - `unavailable`: herdr-core did not answer this time; ask again.
 * - `gone`: the notice cannot reach this session in this terminal, ever.
 */
export type TargetCheck =
  | {
      readonly kind: 'ready';
      readonly codex: true;
      /** Absent for a session without a terminal; Codex's queue needs none. */
      readonly address?: string;
      readonly turn: number;
      readonly condition?: 'idle';
    }
  | {
      readonly kind: 'ready';
      readonly codex?: undefined;
      readonly address: string;
      readonly turn: number;
      readonly condition?: 'idle';
    }
  | {
      readonly kind: 'busy';
      readonly codex?: true;
      /** Absent for a session without a terminal, which only hooks reach. */
      readonly address?: string;
      readonly turn: number;
      readonly status: string;
      readonly acceptsRunning?: true;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason?: string;
      readonly scanIssues?: Record<string, number>;
    }
  | { readonly kind: 'gone'; readonly reason: UndeliverableReason };

export const UNDELIVERABLE_REASONS = [
  /** LCARS has no hook state for the session on this host. */
  'unknown-session',
  /** The session recorded its end. */
  'session-ended',
  /** The session is not in a herdr-core terminal, or was found before
   * LCARS recorded the terminal's foreground process. */
  'not-addressable',
  /** The terminal finished or no longer exists. */
  'terminal-gone',
  /** The terminal now runs some other process. */
  'foreground-changed',
  /** The pane now shows another conversation: another session on this host
   * reported more recently from the same terminal and process. */
  'conversation-switched',
  /** The program never reports its status, so a turn cannot be confirmed. */
  'no-status',
  /** Two notices were typed and neither started a turn. */
  'turn-not-started',
] as const;
export type UndeliverableReason = (typeof UNDELIVERABLE_REASONS)[number];

/** herdr-core status words that mean the program waits for input. `done`
 * is what Claude Code reports after a turn; `error` is a turn that failed,
 * leaving the program at its prompt. */
const AT_PROMPT = new Set(['idle', 'done', 'error']);

/** How long a Codex session whose recorded terminal is gone can remain
 * invisible before it is treated as gone (covers resuming in another tab). */
const CODEX_GONE_AFTER_MS = 15 * 60 * 1000;
/** How long an invisible Codex session with no hook activity can remain
 * before it is treated as gone even if a sibling still holds its old pane. */
const CODEX_ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/** How long a session without a terminal counts as mid-turn after its last
 * hook event. One that died mid-turn records no end. */
const HOOK_TURN_MS = 60 * 60 * 1000;

/**
 * A session LCARS found in no herdr-core terminal, told from its own hooks.
 * Mid-turn, a hook can hand it a notice; idle, only Codex's queue can. The
 * hook sequence stands in for the terminal's turn count.
 */
function checkWithoutTerminal(
  session: HookSessionState,
  now: number,
): TargetCheck | undefined {
  if (session.herdrPaneId || !session.herdrPaneResolved) return undefined;
  const codex = isCodexThread(session.runtime) && { codex: true as const };
  const hooks =
    session.runtime !== undefined &&
    typeof HARNESS_CONTEXT[session.runtime].afterTool === 'string';
  // A prompt that waits on a person holds the turn, and every notice.
  const blocked = session.lastKind === 'blocked';
  const midTurn =
    blocked || session.lastKind === 'prompt' || session.lastKind === 'tool';
  if (hooks && midTurn && now - Date.parse(session.updatedAt) < HOOK_TURN_MS) {
    return {
      kind: 'busy',
      ...codex,
      turn: session.seq,
      ...(blocked
        ? { status: 'blocked' }
        : { status: 'working', acceptsRunning: true }),
    };
  }
  return codex ? { kind: 'ready', ...codex, turn: session.seq } : undefined;
}

/** Whether another conversation took over this session's pane. A harness
 * such as OpenCode or Antigravity serves several conversations from one
 * process, so the terminal's foreground process cannot tell them apart:
 * another session sharing this pane and process that has reported since
 * this session's last event now holds the pane, and a notice typed here
 * would reach that conversation instead. A subagent record names its
 * parent's process, so it never supersedes. */
function supersededInPane(
  session: HookSessionState,
  listSessions: () => HookSessionState[],
): boolean {
  const recorded = session.herdrForeground;
  if (!session.herdrPaneId || !recorded) return false;
  const lastMs = lastEventMs(session);
  return listSessions().some((other) => {
    if (isClaudeSubagentSessionId(other.sessionId)) return false;
    if (other.herdrPaneId !== session.herdrPaneId) return false;
    const otherForeground = other.herdrForeground;
    return (
      otherForeground !== undefined &&
      otherForeground.pid === recorded.pid &&
      otherForeground.start === recorded.start &&
      lastEventMs(other) > lastMs
    );
  });
}

export interface TerminalTargetDependencies {
  readonly findCodex?: (id: string, fresh?: boolean) => Promise<TargetCheck>;
  readonly readSession: (sessionId: string) => HookSessionState | undefined;
  /** Every hook session state this host recorded. A harness such as
   * OpenCode serves several conversations from one process, so only the
   * sessions' own reports can tell which conversation holds a shared
   * pane. */
  readonly listSessions: () => HookSessionState[];
  /** herdr-core's `terminal.get` for a local address. */
  readonly getTerminal: (address: string) => Promise<HerdrCoreAnswer>;
  /** `processStartIdentity` of a local PID. */
  readonly processStart: (pid: number) => string | undefined;
  readonly now?: () => number;
}

export async function checkTerminalTarget(
  deps: TerminalTargetDependencies,
  sessionId: string,
): Promise<TargetCheck> {
  const session = deps.readSession(sessionId);
  if (!session) return { kind: 'gone', reason: 'unknown-session' };
  if (session.lastKind === 'end') {
    return { kind: 'gone', reason: 'session-ended' };
  }
  // SubagentStop records the parent's foreground process. Its prompt belongs
  // to the parent even when the pane and process still match the child record.
  if (isClaudeSubagentSessionId(sessionId)) {
    return { kind: 'gone', reason: 'not-addressable' };
  }

  const target = await lookupTarget(deps, session);
  // A resume, new turn or end can race the terminal RPCs. Neither sending to
  // the old prompt nor expiring a newly resumed session is safe in that case.
  const current = deps.readSession(sessionId);
  if (current?.lastKind === 'end') {
    return { kind: 'gone', reason: 'session-ended' };
  }
  if (!current || current.seq !== session.seq) return { kind: 'unavailable' };
  return target;
}

async function lookupTarget(
  deps: TerminalTargetDependencies,
  session: HookSessionState,
): Promise<TargetCheck> {
  if (isCodexThread(session.runtime)) {
    if (!deps.findCodex)
      return { kind: 'unavailable', reason: 'codex-identity-unknown' };
    const found = await deps.findCodex(session.sessionId);
    if (found.kind === 'unavailable' && found.reason === 'codex-not-visible') {
      const lastActiveMs = Date.parse(
        session.lastShippedAt ?? session.updatedAt,
      );
      const nowMs = (deps.now ?? Date.now)();
      const ageMs = Number.isFinite(lastActiveMs) ? nowMs - lastActiveMs : 0;
      if (ageMs >= CODEX_ABANDONED_AFTER_MS) {
        return { kind: 'gone', reason: 'terminal-gone' };
      }
      const direct = checkWithoutTerminal(session, nowMs);
      if (direct) return direct;
      if (ageMs >= CODEX_GONE_AFTER_MS && session.herdrPaneId) {
        const pane = await deps.getTerminal(session.herdrPaneId);
        const paneGone = !pane.ok
          ? pane.absent ||
            pane.error === 'not_found' ||
            pane.error === 'finished'
          : asRecord(pane.result)?.['state'] === 'finished';
        if (paneGone) {
          // The thread may have switched panes while terminal.get was in flight.
          const latest = await deps.findCodex(session.sessionId, true);
          if (
            latest.kind === 'unavailable' &&
            latest.reason === 'codex-not-visible'
          )
            return { kind: 'gone', reason: 'terminal-gone' };
          return latest;
        }
      }
    }
    return found;
  }
  // Its Gateway attaches it again after a restart, so the notice waits.
  if (
    session.runtime &&
    HARNESS_TERMINAL[session.runtime].addressedBy === 'attachment'
  )
    return { kind: 'unavailable', reason: 'not-attached' };
  const address = session.herdrPaneId;
  const recorded = session.herdrForeground;
  if (!address || !recorded)
    return (
      checkWithoutTerminal(session, (deps.now ?? Date.now)()) ?? {
        kind: 'gone',
        reason: 'not-addressable',
      }
    );

  const answer = await deps.getTerminal(address);
  if (!answer.ok) {
    return answer.absent ||
      answer.error === 'not_found' ||
      answer.error === 'finished'
      ? { kind: 'gone', reason: 'terminal-gone' }
      : { kind: 'unavailable' };
  }
  const terminal = asRecord(answer.result);
  if (!terminal) return { kind: 'unavailable' };
  if (terminal['state'] === 'finished') {
    return { kind: 'gone', reason: 'terminal-gone' };
  }
  if (terminal['state'] !== 'live') return { kind: 'unavailable' };
  const foregroundPid = asRecord(terminal['foreground'])?.['pid'];
  if (
    foregroundPid !== recorded.pid ||
    deps.processStart(recorded.pid) !== recorded.start
  ) {
    return { kind: 'gone', reason: 'foreground-changed' };
  }
  if (supersededInPane(session, deps.listSessions)) {
    return { kind: 'gone', reason: 'conversation-switched' };
  }
  const app = asRecord(terminal['status'])?.['app'];
  // A legacy hook record may lack runtime. A matching foreground process
  // cannot identify a Codex thread, so never fall through to hc send.
  if (app === 'codex' || asRecord(terminal['foreground'])?.['name'] === 'codex')
    return { kind: 'unavailable', reason: 'codex-identity-unknown' };
  const status = asRecord(terminal['status'])?.['state'];
  if (typeof status !== 'string') return { kind: 'gone', reason: 'no-status' };
  const rawTurn = terminal['turn'];
  const turn =
    typeof rawTurn === 'number' && Number.isSafeInteger(rawTurn) ? rawTurn : 0;
  const acceptsRunning = status === 'working' && QUEUING_APPS.has(app);
  // herdr-core detects Antigravity and OpenCode lifecycle from screen scraping
  // (no Stop hook), which can freeze on `working` (e.g. when a background task
  // footer stays on screen). herdr-core's `status_ms` is an epoch-millisecond
  // timestamp; when LCARS's own Stop hook fired after `status_ms`, the session
  // is back at its prompt. Omit `condition: 'idle'` so `hc send` does not
  // reject on the stale screen status (dialogs stay blocked by both
  // `status !== 'working'` here and `hc send` itself).
  const statusMs = terminal['status_ms'];
  const stoppedAt =
    session.lastKind === 'stop' || session.lastKind === 'stop-failed'
      ? Date.parse(session.lastShippedAt ?? session.updatedAt)
      : Number.NaN;
  const hookStoppedAfterStatus =
    session.runtime !== undefined &&
    HARNESS_TERMINAL[session.runtime].stopOverridesScreenStatus &&
    status === 'working' &&
    typeof statusMs === 'number' &&
    Number.isFinite(statusMs) &&
    Number.isFinite(stoppedAt) &&
    stoppedAt > statusMs;
  // hc cannot express an exact done/error predicate. Keep the existing
  // prompt path for those states, including hc's submission-time dialog check.
  return AT_PROMPT.has(status) || hookStoppedAfterStatus
    ? {
        kind: 'ready',
        address,
        turn,
        ...(status === 'idle' && { condition: 'idle' as const }),
      }
    : {
        kind: 'busy',
        address,
        turn,
        status,
        ...(acceptsRunning && { acceptsRunning: true as const }),
      };
}
