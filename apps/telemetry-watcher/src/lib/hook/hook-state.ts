import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  isHerdrPaneId,
  type SessionEventKind,
  type SessionEventV1,
  type SessionStopFailureReason,
} from '@agent-lcars/telemetry';

import { writeJsonAtomic } from '../atomic-file';
import { acquireFileLock, releaseFileLock } from './file-lock';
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
  /** When the session asked the question that still waits for an answer while
   * it works on or its turn is over, ISO. Its text is never kept here. */
  readonly openQuestionAt?: string;
  /** Prompts raised up to this time are answered, ISO. Kept because an
   * answer's hook can be recorded before the prompt's own. */
  readonly answeredAt?: string;
  /** When the session's own event last came from outside the allowlist, ISO.
   * Reports that name no directory, the terminal's and a subagent's, are
   * refused until {@link stillOutside} removes it. Never sent. */
  readonly outsideAt?: string;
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
  /** The session's own transcript file, as its hook last named it. Kept in
   * this local file only, never sent: the transcript sharer follows it when
   * the operator's standing consent covers the session. */
  readonly transcriptPath?: string;
  readonly updatedAt: string;
}

/** A session seen in more repositories than this has left scope. */
export const MAX_OBSERVED_REPOS = 8;
const OBSERVED_REPO = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const SCOPE_SUFFIX = '.scope';
const LEFT_SCOPE_SUFFIX = '.left-scope';
const SUBAGENT_OUTSIDE_SUFFIX = '.subagent-outside';
const SPOILED = '!';

/**
 * The repositories in a scope record, or `spoiled` for one that cannot be
 * trusted to be complete: every entry ends its own line, so an empty file or
 * an unfinished last line is a write that was cut off.
 */
function parseScopeRecord(text: string): string[] | 'spoiled' {
  if (!text.endsWith('\n')) return 'spoiled';
  return text.split('\n').filter(Boolean);
}

/** Where a hook event found a session or one of its subagents working: an
 * allowlisted repository, or `outside` every one (an unlisted checkout, or
 * no checkout at all). */
export type SessionSeen = { owner: string; name: string } | 'outside';

/** Where this host saw a session work, from its first hook event on. */
export interface SessionScope {
  /** Seen outside every allowlisted repository, in too many of them, or
   * tracked only from part-way through. Never cleared. */
  readonly leftScope: boolean;
  /** Lower-case `owner/name`, in the order first seen. */
  readonly repos: readonly string[];
}

/**
 * Record where one hook event found a session, for standing transcript
 * consent. Two files beside its state, never sent: `<id>.scope`, one
 * repository a line, and the empty marker `<id>.left-scope`. Both only ever
 * grow, so a write needs no lock, survives every state write, and two hooks
 * at once cannot lose a record.
 *
 * A record starts only when `begins` says this event is the session's
 * first: one first seen later, or already holding state, has a history this
 * host did not see, so it is marked. The record appears whole or not at
 * all, and one found empty or cut off mid-line is marked too: a hook killed
 * while writing must not leave a record that reads as a clean start.
 * Returns false when the event could not be recorded at all. It first tries
 * to spoil the record so the session is still never shared.
 */
export function recordSessionScope(
  stateDirectory: string,
  sessionId: string,
  seen: readonly SessionSeen[],
  begins: boolean,
): boolean {
  const directory = hookSessionStateDirectory(stateDirectory);
  const marker = path.join(directory, `${sessionId}${LEFT_SCOPE_SUFFIX}`);
  const record = path.join(directory, `${sessionId}${SCOPE_SUFFIX}`);
  const mark = (): boolean => {
    try {
      fs.writeFileSync(marker, '', { flag: 'a', mode: 0o600 });
      return true;
    } catch {
      // Fall through: make the record itself unusable.
    }
    try {
      // Not a repository name, so the record reads as out of scope.
      fs.writeFileSync(record, `${SPOILED}\n`, { flag: 'a', mode: 0o600 });
      return true;
    } catch {
      // Fall through: no record at all is never shared either.
    }
    try {
      fs.rmSync(record, { force: true });
      return !fs.existsSync(record);
    } catch {
      return false;
    }
  };
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const slugs = seen.map((entry) =>
      entry === 'outside'
        ? undefined
        : `${entry.owner}/${entry.name}`.toLowerCase(),
    );
    if (
      slugs.length === 0 ||
      slugs.some((slug) => !slug || !OBSERVED_REPO.test(slug))
    )
      return mark();
    const read = (): string[] | 'spoiled' | undefined => {
      try {
        return parseScopeRecord(fs.readFileSync(record, 'utf8'));
      } catch {
        return undefined;
      }
    };
    const lines = (entries: readonly string[]) =>
      entries.map((slug) => `${slug}\n`).join('');
    const seenNow = [...new Set(slugs as string[])];
    let known = read();
    if (known === 'spoiled') return mark();
    if (!known) {
      if (!begins || fs.existsSync(path.join(directory, `${sessionId}.json`)))
        return mark();
      if (seenNow.length > MAX_OBSERVED_REPOS) return mark();
      // Written elsewhere and linked into place, so the record is never
      // seen empty or half-written; the link fails if another hook of this
      // session got there first, and this one then adds to that record.
      const draft = `${record}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(draft, lines(seenNow), { flag: 'wx', mode: 0o600 });
        fs.linkSync(draft, record);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      } finally {
        fs.rmSync(draft, { force: true });
      }
      known = read();
      if (!known || known === 'spoiled') return mark();
    }
    const unique = new Set(known);
    const added = seenNow.filter((slug) => !unique.has(slug));
    if (added.length === 0) return true;
    if (unique.size + added.length > MAX_OBSERVED_REPOS) return mark();
    fs.writeFileSync(record, lines(added), { flag: 'a', mode: 0o600 });
    return true;
  } catch {
    return mark();
  }
}

/** What was recorded for a session; undefined when nothing was. */
export function readSessionScope(
  stateDirectory: string,
  sessionId: string,
): SessionScope | undefined {
  const directory = hookSessionStateDirectory(stateDirectory);
  const leftScope = fs.existsSync(
    path.join(directory, `${sessionId}${LEFT_SCOPE_SUFFIX}`),
  );
  let repos: string[] | 'spoiled' | undefined;
  try {
    repos = parseScopeRecord(
      fs.readFileSync(
        path.join(directory, `${sessionId}${SCOPE_SUFFIX}`),
        'utf8',
      ),
    );
  } catch {
    repos = undefined;
  }
  if (!leftScope && !repos) return undefined;
  const spoiled = repos === 'spoiled';
  const unique = [...new Set(repos === 'spoiled' ? [] : (repos ?? []))];
  return {
    leftScope:
      leftScope ||
      spoiled ||
      unique.length > MAX_OBSERVED_REPOS ||
      !unique.every((repo) => OBSERVED_REPO.test(repo)),
    repos: unique,
  };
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
    const answeredAt = record['answeredAt'];
    const openQuestionAt = record['openQuestionAt'];
    const outsideAt = record['outsideAt'];
    const repoScoped = record['repoScoped'] === true;
    const herdrPaneId = record['herdrPaneId'];
    const herdrForeground = parseForeground(record['herdrForeground']);
    const herdrPaneResolved = record['herdrPaneResolved'] === true;
    const herdrPaneCheckedAt = record['herdrPaneCheckedAt'];
    const transcriptPath = record['transcriptPath'];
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
      ...(typeof openQuestionAt === 'string' &&
        Number.isFinite(Date.parse(openQuestionAt)) && { openQuestionAt }),
      ...(typeof answeredAt === 'string' && { answeredAt }),
      ...(typeof outsideAt === 'string' && { outsideAt }),
      ...(repoScoped && { repoScoped }),
      ...(typeof herdrPaneId === 'string' &&
        isHerdrPaneId(herdrPaneId) && { herdrPaneId }),
      ...(typeof herdrPaneId === 'string' &&
        isHerdrPaneId(herdrPaneId) &&
        herdrForeground && { herdrForeground }),
      ...(herdrPaneResolved && { herdrPaneResolved }),
      ...(typeof herdrPaneCheckedAt === 'string' && { herdrPaneCheckedAt }),
      ...(typeof transcriptPath === 'string' &&
        path.isAbsolute(transcriptPath) && { transcriptPath }),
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

/** Every session state this host recorded. Checks that must see the whole
 * host — whether another conversation in the same terminal has taken over
 * the pane, for example — read them all here. A missing or unreadable
 * directory reads as empty; lock files are not session state. */
export function listHookSessionStates(
  stateDirectory: string,
): HookSessionState[] {
  const directory = hookSessionStateDirectory(stateDirectory);
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  const states: HookSessionState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const state = readHookSessionState(
      stateDirectory,
      name.slice(0, -'.json'.length),
    );
    if (state) states.push(state);
  }
  return states;
}

/** Notes that a session this host reports now works outside the allowlist,
 * and that its event there closed an open question. A session with no state has
 * nothing to note. */
export async function markSessionOutside(
  stateDirectory: string,
  sessionId: string,
  event: ObservedEvent,
): Promise<void> {
  const { at } = event;
  const known = (state: HookSessionState | undefined) =>
    !state ||
    (state.outsideAt !== undefined &&
      state.outsideAt >= at &&
      openQuestionAfter(state, event).openQuestionAt === state.openQuestionAt);
  if (known(readHookSessionState(stateDirectory, sessionId))) return;
  const lockPath = hookSessionLockPath(stateDirectory, sessionId);
  if (!(await acquireFileLock(lockPath, { waitMs: 5_000, staleMs: 30_000 })))
    return;
  try {
    const state = readHookSessionState(stateDirectory, sessionId);
    if (state && !known(state)) {
      const { openQuestionAt: _open, outsideAt, ...rest } = state;
      writeHookSessionState(stateDirectory, {
        ...rest,
        ...openQuestionAfter(state, event),
        ...answeredAfter(state, event),
        outsideAt: outsideAt && outsideAt > at ? outsideAt : at,
      });
    }
  } finally {
    releaseFileLock(lockPath);
  }
}

const subagentOutsideMarker = (stateDirectory: string, sessionId: string) =>
  path.join(
    hookSessionStateDirectory(stateDirectory),
    `${sessionId}${SUBAGENT_OUTSIDE_SUFFIX}`,
  );

/** Notes, for the rest of the session, that a subagent of it worked outside
 * the allowlist: the terminal cannot show whose dialog it holds, so its text
 * is left out from then on. An empty file beside the state, never sent, so it
 * needs no lock and survives every state write. False when it could not be
 * written. */
export function markSubagentOutside(
  stateDirectory: string,
  sessionId: string,
): boolean {
  try {
    const marker = subagentOutsideMarker(stateDirectory, sessionId);
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, '', { flag: 'a', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function hadSubagentOutside(
  stateDirectory: string,
  sessionId: string,
): boolean {
  return fs.existsSync(subagentOutsideMarker(stateDirectory, sessionId));
}

/** The state's `outsideAt` once this event is recorded. An event from outside
 * the allowlist sets it, never clears it. Only the session's own, later event
 * from inside shows that it came back: hooks can be recorded
 * out of order, and a subagent's directory is not its parent's. */
export function stillOutside(
  state: HookSessionState | undefined,
  event: ObservedEvent,
): { outsideAt?: string } {
  const outsideAt = state?.outsideAt;
  if (event.outside)
    return {
      outsideAt: outsideAt && outsideAt > event.at ? outsideAt : event.at,
    };
  if (!outsideAt) return {};
  return event.by === SESSION_ITSELF && event.at > outsideAt
    ? {}
    : { outsideAt };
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
  /** The session worked outside the allowlist when it sent this. */
  readonly outside?: boolean;
  /** {@link SESSION_ITSELF} or a subagent's id; absent for the terminal. */
  readonly by?: string;
  /** How long a finished tool ran, when the harness says. */
  readonly durationMs?: number;
  readonly stopFailureReason?: SessionStopFailureReason;
  /** It asks a question that does not stop the session. */
  readonly asksOpenQuestion?: boolean;
  /** The user stopped the turn. */
  readonly interrupted?: boolean;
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
  // A failure from before the last prompt or answer is an earlier turn's.
  if (
    kind === 'stop-failed' &&
    state.answeredAt &&
    at < Date.parse(state.answeredAt)
  )
    return false;
  const last = lastEventMs(state);
  if (kind === 'blocked') {
    if (state.lastKind === 'end') return false;
    if (state.answeredAt && at <= Date.parse(state.answeredAt)) return false;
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

/** The state's `answeredAt` once this event is known. An answer or the user's
 * next message covers every prompt before it, and a tool the prompts before
 * the tool started. */
export function answeredAfter(
  state: HookSessionState | undefined,
  event: ObservedEvent,
): { answeredAt?: string } {
  const known = state?.answeredAt;
  let ms: number | undefined;
  if (event.by === SESSION_ITSELF) {
    if (event.kind === 'heartbeat' || event.kind === 'prompt')
      ms = Date.parse(event.at);
    else if (event.kind === 'tool' && event.durationMs !== undefined)
      ms = Date.parse(event.at) - event.durationMs;
  }
  if (ms !== undefined && !(known && Date.parse(known) >= ms))
    return { answeredAt: new Date(ms).toISOString() };
  return known ? { answeredAt: known } : {};
}

/** The state's `openQuestionAt` once this event is known
 * (docs/hooks-telemetry-design.md §4.8, "Open questions"). Only the user's next
 * message, an interrupt, a failed turn or the end closes it: not work, a turn's
 * end, or an approval in between. An answer can be recorded before its
 * question. */
export function openQuestionAfter(
  state: HookSessionState | undefined,
  event: ObservedEvent,
): { openQuestionAt?: string } {
  const known = state?.openQuestionAt;
  const at = Date.parse(event.at);
  if (event.asksOpenQuestion) {
    const answered =
      state?.lastKind === 'end' ||
      (state?.answeredAt !== undefined && at <= Date.parse(state.answeredAt));
    if (!answered && !(known && Date.parse(known) >= at))
      return { openQuestionAt: event.at };
  }
  if (!known) return {};
  const closes =
    event.kind === 'end' ||
    ((event.kind === 'prompt' ||
      event.kind === 'stop-failed' ||
      event.interrupted === true) &&
      at >= Date.parse(known));
  return closes ? {} : { openQuestionAt: known };
}

/** What an event says of the question that stays open after it. `ask` is given
 * with the question itself only: later events keep what is stored. */
export function openQuestionBlock(
  openQuestionAt: string | undefined,
  ask?: string,
): Pick<SessionEventV1, 'blocked'> {
  return openQuestionAt === undefined
    ? {}
    : {
        blocked: {
          reason: 'question',
          since: openQuestionAt,
          ...(ask ? { ask } : { standing: true }),
        },
      };
}

/** The time of a block shown above an open question, which must not take the
 * question's. A later block continues that one as usual. */
export function sinceAboveQuestion(
  state: HookSessionState | undefined,
  at: string,
): { since?: string } {
  return state?.openQuestionAt && state.lastKind !== 'blocked'
    ? { since: at }
    : {};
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
