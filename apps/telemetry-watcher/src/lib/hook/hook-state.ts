import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  isHerdrPaneId,
  type SessionEventKind,
  type SessionStopFailureReason,
} from '@agent-lcars/telemetry';

import { writeJsonAtomic } from '../atomic-file';
import type { HerdrForegroundProcess } from './herdr-pane';
import { type HookRuntime, isHookRuntime } from './hook-payload';

/**
 * Per-session client state under `~/.local/state/agent-lcars/hook-sessions/`
 * (docs/hooks-telemetry-design.md §4.1 step 3).
 */
export const HOOK_SESSIONS_SUBDIRECTORY = 'hook-sessions';

/** The block a session's last event reported. */
export interface HookSessionBlock {
  readonly at: string;
  /** Who raised it: {@link SESSION_ITSELF} or a subagent's id. Absent when
   * only the terminal reported it. */
  readonly by?: string;
}

export const SESSION_ITSELF = 'session';

export interface HookSessionState {
  readonly version: 1;
  readonly runtime?: HookRuntime;
  readonly sessionId: string;
  /** Last `seq` assigned to an event for this session. */
  readonly seq: number;
  /** When an event was last appended to the spool, ISO. */
  readonly lastShippedAt?: string;
  /** When a subagent's liveness-only event for this session was last
   * appended, ISO. Kept apart from `lastShippedAt` so liveness never takes
   * the throttle window from the session's own summary-bearing events. */
  readonly lastLivenessAt?: string;
  /** When the flusher last got a 2xx for one of this session's events, ISO.
   * Unlike `updatedAt`, this records that the hook path really delivered. */
  readonly lastDeliveredAt?: string;
  readonly lastKind?: SessionEventKind;
  /** Set exactly while `lastKind` is `blocked`. */
  readonly blocked?: HookSessionBlock;
  /** Set once an event shipped with a repository. Such a session never
   * reverts to host-scoped: a later event from a workspace root is skipped
   * so it cannot clear the repository evidence the stored doc holds. */
  readonly repoScoped?: true;
  /** The herdr-core terminal this session was last found in
   * (`herdr-pane.ts`). */
  readonly herdrPaneId?: string;
  /** The session's own process, as the terminal's foreground when the pane
   * was found. The delivery agent types into the pane only while it still
   * runs this process (`events/terminal-target.ts`). */
  readonly herdrForeground?: HerdrForegroundProcess;
  /** Set once the terminal lookup gave a definite answer, found or not, so
   * later events reuse it instead of asking herdr-core again. */
  readonly herdrPaneResolved?: true;
  /** When herdr-core last failed to answer, ISO, so retries back off. */
  readonly herdrPaneCheckedAt?: string;
  readonly updatedAt: string;
}

/** `PostToolUse` fires per tool call; a session summary rarely changes in
 * a meaningful way faster than this. Lifecycle kinds always ship. */
export const TOOL_EVENT_THROTTLE_MS = 15_000;

/** A subagent tool call only proves its parent is still working, and idle
 * detection works on a scale of minutes, so one such event a minute is
 * enough. */
export const SUBAGENT_LIVENESS_THROTTLE_MS = 60_000;

export function hookSessionStateDirectory(stateDirectory: string): string {
  return path.join(stateDirectory, HOOK_SESSIONS_SUBDIRECTORY);
}

export function readHookSessionState(
  stateDirectory: string,
  sessionId: string,
): HookSessionState | undefined {
  const filePath = path.join(
    hookSessionStateDirectory(stateDirectory),
    `${sessionId}.json`,
  );
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== 1 || record['sessionId'] !== sessionId) {
      return undefined;
    }
    const seq = record['seq'];
    const updatedAt = record['updatedAt'];
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      typeof updatedAt !== 'string'
    ) {
      return undefined;
    }
    const lastShippedAt = record['lastShippedAt'];
    const lastLivenessAt = record['lastLivenessAt'];
    const lastDeliveredAt = record['lastDeliveredAt'];
    const lastKind = record['lastKind'];
    const repoScoped = record['repoScoped'] === true;
    const herdrPaneId = record['herdrPaneId'];
    const herdrForeground = parseForeground(record['herdrForeground']);
    const herdrPaneResolved = record['herdrPaneResolved'] === true;
    const herdrPaneCheckedAt = record['herdrPaneCheckedAt'];
    return {
      version: 1,
      sessionId,
      ...(isHookRuntime(record['runtime']) && { runtime: record['runtime'] }),
      seq,
      updatedAt,
      ...(typeof lastShippedAt === 'string' && { lastShippedAt }),
      ...(typeof lastLivenessAt === 'string' && { lastLivenessAt }),
      ...(typeof lastDeliveredAt === 'string' && { lastDeliveredAt }),
      ...(typeof lastKind === 'string' && {
        lastKind: lastKind as SessionEventKind,
      }),
      ...(lastKind === 'blocked' && {
        blocked: parseBlock(record['blocked']) ?? { at: updatedAt },
      }),
      ...(repoScoped && { repoScoped }),
      ...(typeof herdrPaneId === 'string' &&
        isHerdrPaneId(herdrPaneId) && { herdrPaneId }),
      ...(typeof herdrPaneId === 'string' &&
        isHerdrPaneId(herdrPaneId) &&
        herdrForeground && { herdrForeground }),
      ...(herdrPaneResolved && { herdrPaneResolved }),
      ...(typeof herdrPaneCheckedAt === 'string' && { herdrPaneCheckedAt }),
    };
  } catch {
    return undefined;
  }
}

function parseBlock(value: unknown): HookSessionBlock | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { at, by } = value as Record<string, unknown>;
  return typeof at === 'string' && Number.isFinite(Date.parse(at))
    ? { at, ...(typeof by === 'string' && { by }) }
    : undefined;
}

function parseForeground(value: unknown): HerdrForegroundProcess | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { pid, start } = value as Record<string, unknown>;
  return typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    typeof start === 'string' &&
    start.length > 0 &&
    start.length <= 128
    ? { pid, start }
    : undefined;
}

/** Crash-safe rename-into-place, mode 0700 directory. */
export function writeHookSessionState(
  stateDirectory: string,
  state: HookSessionState,
): void {
  const directory = hookSessionStateDirectory(stateDirectory);
  writeJsonAtomic(path.join(directory, `${state.sessionId}.json`), state);
}

/** Whether this event kind should be appended now, given the last ship. */
export function shouldShipEvent(
  kind: SessionEventKind,
  state: HookSessionState | undefined,
  now: string,
  throttleMs = TOOL_EVENT_THROTTLE_MS,
): boolean {
  if (kind !== 'tool' || state?.lastKind === 'blocked') return true;
  if (!state?.lastShippedAt) return true;
  const elapsed = Date.parse(now) - Date.parse(state.lastShippedAt);
  return !Number.isFinite(elapsed) || elapsed >= throttleMs;
}

export interface ObservedEvent {
  readonly kind: SessionEventKind;
  /** When it happened, ISO. */
  readonly at: string;
  /** {@link SESSION_ITSELF} or a subagent's id; absent for the terminal. */
  readonly by?: string;
  /** How long a finished tool ran, when the harness says. */
  readonly durationMs?: number;
  readonly stopFailureReason?: SessionStopFailureReason;
}

/** A failed turn can fire both its failure event and an ordinary stop. */
const SAME_STOP_MS = 10_000;

/** When the session's last event happened, epoch milliseconds. */
export function lastEventMs(state: HookSessionState): number {
  return Math.max(
    ...[state.lastShippedAt, state.lastLivenessAt].map((at) =>
      at ? Date.parse(at) : Number.NEGATIVE_INFINITY,
    ),
  );
}

/**
 * Whether an event still says something new about whether the session waits
 * on a person or failed its turn (docs/hooks-telemetry-design.md §4.8,
 * "Ordering"). Hooks run concurrently and the terminal reports the same
 * changes, so events arrive late and twice.
 */
export function isCurrentEvent(
  state: HookSessionState | undefined,
  event: ObservedEvent,
): boolean {
  const { kind } = event;
  if (!state) return kind !== 'blocked' && kind !== 'heartbeat';
  const at = Date.parse(event.at);
  const last = lastEventMs(state);
  if (kind === 'blocked') {
    if (state.lastKind === 'end') return false;
    // A parallel tool's end proves nothing about this prompt.
    return at >= last || state.lastKind === 'tool';
  }
  if (state.lastKind === 'blocked') {
    if (kind === 'end') return true;
    const blockedAt = Date.parse(state.blocked?.at ?? state.updatedAt);
    if (kind !== 'tool') return at >= blockedAt;
    const by = state.blocked?.by;
    return (
      at - (event.durationMs ?? 0) >= blockedAt &&
      (by === undefined || event.by === by)
    );
  }
  if (kind === 'heartbeat') return false;
  if (state.lastKind === 'stop-failed') {
    if (kind === 'stop') return at - last > SAME_STOP_MS;
    if (kind === 'stop-failed')
      return (event.stopFailureReason ?? 'unknown') !== 'unknown';
  }
  return true;
}

/** Whether a subagent's liveness-only event for its parent should be
 * appended now. Any event the parent shipped recently already proves it is
 * live; the parent's own throttle never reads this. */
export function shouldShipSubagentLiveness(
  state: HookSessionState | undefined,
  now: string,
  throttleMs = SUBAGENT_LIVENESS_THROTTLE_MS,
): boolean {
  if (state?.lastKind === 'blocked') return true;
  const last = state ? lastEventMs(state) : Number.NEGATIVE_INFINITY;
  const elapsed = Date.parse(now) - last;
  return Number.isNaN(elapsed) || elapsed >= throttleMs;
}

/** Lock file guarding one session's read-modify-write of its state, so two
 * overlapping async hooks never assign the same `seq`. */
export function hookSessionLockPath(
  stateDirectory: string,
  sessionId: string,
): string {
  return path.join(
    hookSessionStateDirectory(stateDirectory),
    `${sessionId}.lock`,
  );
}

/** Records a successful delivery for the session, keeping every other field. */
export function markHookSessionDelivered(
  stateDirectory: string,
  sessionId: string,
  now: string,
): void {
  const state = readHookSessionState(stateDirectory, sessionId);
  writeHookSessionState(stateDirectory, {
    version: 1,
    sessionId,
    seq: 0,
    ...state,
    lastDeliveredAt: now,
    updatedAt: now,
  });
}

/**
 * Written by the runner before `runner finalize` (runtime/hook-telemetry-
 * bootstrap.sh). A hook that takes its session lock after the fence exists
 * records nothing, so no late event can follow the authoritative final doc
 * and reopen an ended session.
 */
export const HOOK_FENCE_FILE = 'hook-fence';

export function isHookFenced(stateDirectory: string): boolean {
  return fs.existsSync(path.join(stateDirectory, HOOK_FENCE_FILE));
}
