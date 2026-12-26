import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type SessionAgent,
  type SessionBlockReason,
  type SessionEventV1,
} from '@agent-lcars/telemetry';

import { acquireFileLock, releaseFileLock } from './file-lock';
import {
  answeredAfter,
  hadSubagentOutside,
  hookSessionLockPath,
  type HookSessionState,
  isCurrentEvent,
  isHookFenced,
  lastEventMs,
  openQuestionAfter,
  openQuestionBlock,
  readHookSessionState,
  SESSION_ITSELF,
  sinceAboveQuestion,
  writeHookSessionState,
} from './hook-state';
import { appendToSpool, spoolPath } from './spool';

/**
 * One change a session's terminal reported (docs/hooks-telemetry-design.md
 * §4.8). `answered`, `stopped` and `gone` only ever end a recorded block.
 */
export type PaneChange =
  | {
      readonly kind: 'blocked';
      readonly reason: SessionBlockReason;
      /** What the terminal says is asked. */
      readonly ask?: string;
      /** Set when the hooks could not find the terminal themselves. */
      readonly paneId?: string;
    }
  | { readonly kind: 'answered' | 'stopped' | 'failed' | 'gone' };

const EVENT_KINDS = {
  blocked: 'blocked',
  answered: 'heartbeat',
  stopped: 'stop',
  failed: 'stop-failed',
  gone: 'end',
} as const;

/** The same turn's stop hook can fire just after the terminal's error. */
const FAILURE_SLACK_MS = 10_000;

/** A dialog opens once the hook that announced it has run. */
const DIALOG_SLACK_MS = 10_000;

/** Whether a dialog the terminal shows is the one already recorded, not one
 * opened since. No hook announces a question of a harness whose blocks are
 * read from its terminal, so a question is never a hook's block. */
function isStandingDialog(
  blocked: HookSessionState['blocked'],
  change: Extract<PaneChange, { kind: 'blocked' }>,
  occurredAt: string,
): boolean {
  if (!blocked) return true;
  const later = Date.parse(occurredAt) - Date.parse(blocked.at);
  return blocked.by === undefined
    ? later <= 0
    : change.reason !== 'question' && later <= DIALOG_SLACK_MS;
}

export interface PaneEventDependencies {
  readonly stateDirectory: string;
  readonly host: string;
  readonly clientVersion: string;
  readonly randomId: () => string;
}

/**
 * Spools a change for a session the hooks already record, under the same
 * lock and `seq` they use. False when it says nothing new.
 */
export async function recordPaneChange(
  deps: PaneEventDependencies,
  session: { readonly sessionId: string; readonly agent: SessionAgent },
  change: PaneChange,
  occurredAt: string,
): Promise<boolean> {
  const { stateDirectory } = deps;
  const { sessionId, agent } = session;
  const lockPath = hookSessionLockPath(stateDirectory, sessionId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (!(await acquireFileLock(lockPath, { waitMs: 5_000, staleMs: 30_000 })))
    return false;
  try {
    if (isHookFenced(stateDirectory)) return false;
    const state = readHookSessionState(stateDirectory, sessionId);
    if (!state || state.seq === 0 || state.lastKind === 'end') return false;
    if (state.outsideAt) return false;
    const wasBlocked = state.lastKind === 'blocked';
    const kind = EVENT_KINDS[change.kind];
    let at = occurredAt;
    const standing =
      wasBlocked &&
      change.kind === 'blocked' &&
      isStandingDialog(state.blocked, change, occurredAt);
    if (change.kind === 'blocked') {
      // The hook that reported this block could not name the terminal.
      if (standing && change.paneId)
        at = new Date(
          Math.max(Date.parse(occurredAt), lastEventMs(state)),
        ).toISOString();
      else if (standing) return false;
    } else if (change.kind === 'failed') {
      // Only that stop: an error older than a new prompt is the last turn's.
      const slack = state.lastKind === 'stop' ? FAILURE_SLACK_MS : 0;
      if (Date.parse(occurredAt) < lastEventMs(state) - slack) return false;
    } else if (
      !wasBlocked &&
      !(change.kind === 'gone' && state.openQuestionAt)
    ) {
      return false;
    }
    if (!isCurrentEvent(state, { kind, at })) return false;

    const { openQuestionAt } =
      kind === 'blocked'
        ? state
        : openQuestionAfter(state, { kind, at, by: SESSION_ITSELF });
    const seq = state.seq + 1;
    const event: SessionEventV1 = {
      version: 1,
      eventId: deps.randomId(),
      seq,
      occurredAt: at,
      host: deps.host,
      agent,
      sessionId,
      kind,
      runtime: {
        name: agent,
        hookEvent: 'herdr-core',
        clientVersion: deps.clientVersion,
      },
      ...(change.kind === 'blocked' && {
        blocked: {
          reason: change.reason,
          ...sinceAboveQuestion(state, at),
          ...(standing
            ? { standing: true as const }
            : change.ask &&
              !hadSubagentOutside(stateDirectory, sessionId) && {
                ask: change.ask,
              }),
        },
        ...(change.paneId && { herdrPane: { paneId: change.paneId } }),
      }),
      ...(kind !== 'blocked' && openQuestionBlock(openQuestionAt)),
      ...(change.kind === 'failed' && { stopFailure: { reason: 'unknown' } }),
    };
    appendToSpool(spoolPath(stateDirectory), event);
    const { blocked, openQuestionAt: _open, ...rest } = state;
    writeHookSessionState(stateDirectory, {
      ...rest,
      seq,
      lastKind: kind,
      ...(openQuestionAt && { openQuestionAt }),
      ...(kind === 'blocked' && {
        blocked: { at, ...(standing && blocked?.by && { by: blocked.by }) },
      }),
      ...(kind === 'blocked' || kind === 'heartbeat'
        ? { lastLivenessAt: at }
        : { lastShippedAt: at }),
      ...answeredAfter(state, { kind, at, by: SESSION_ITSELF }),
      updatedAt: at,
    });
    return true;
  } finally {
    releaseFileLock(lockPath);
  }
}
