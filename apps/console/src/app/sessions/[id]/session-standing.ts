import type {
  SessionBlockReason,
  SessionDoc,
  SessionLiveness,
} from '@agent-lcars/telemetry';

import { type ItemAnchor, itemHref } from '../../../lib/item-href';
import type { StateTone } from '../../ops-primitives';

/**
 * Where a session stands, in the words its page leads with
 * (docs/console-information-architecture.md, "Session page"). The page joins
 * `lead`, the age of `at` and `tail` into one sentence.
 */
export interface SessionStanding {
  tone: StateTone;
  /** Before the age: "Working · active", "Finished". */
  lead: string;
  /** The time the sentence dates itself by: when a blocked session began to
   * wait, otherwise its last activity. */
  at: string;
  /** Whether the sentence adds "after <duration>". Only a session that is
   * over has a duration worth stating. */
  over: boolean;
  /** After the age and duration: why a failed session failed. */
  reason?: string;
}

/** Claude Code's result subtypes in plain words. Any other subtype is the
 * CLI's to add, so it is shown as recorded. */
function failureReason(subtype: string): string {
  if (subtype === 'error_max_turns') return 'stopped at the turn limit';
  if (subtype === 'error_during_execution') return 'failed during execution';
  return subtype;
}

const WAITING_FOR: Record<SessionBlockReason, string> = {
  permission: 'Waiting for approval · since',
  question: 'Waiting for an answer · since',
  auth: 'Waiting for sign-in · since',
  unknown: 'Waiting for a person · since',
};

/**
 * `liveness` is the displayed one (`displayLiveness`), so the sentence and
 * the mark beside it never disagree. Idle never claims the session waits on
 * a person: liveness decays with age and cannot tell a finished turn from a
 * long tool call.
 */
export function sessionStanding(
  doc: Pick<SessionDoc, 'blocked' | 'lastActivityAt' | 'result'>,
  liveness: SessionLiveness,
): SessionStanding {
  const at = doc.lastActivityAt;
  if (liveness === 'blocked')
    return {
      tone: 'warn',
      lead: WAITING_FOR[doc.blocked?.reason ?? 'unknown'],
      at: doc.blocked?.since ?? at,
      over: false,
    };
  if (liveness === 'live')
    return { tone: 'busy', lead: 'Working · active', at, over: false };
  if (liveness === 'idle')
    return { tone: 'idle', lead: 'Idle · last active', at, over: false };
  if (liveness === 'stale')
    return { tone: 'warn', lead: 'Stale · last active', at, over: false };
  if (!doc.result) return { tone: 'neutral', lead: 'Ended', at, over: true };
  if (!doc.result.isError)
    return { tone: 'ok', lead: 'Finished', at, over: true };
  return {
    tone: 'fail',
    lead: 'Failed',
    at,
    over: true,
    reason: failureReason(doc.result.subtype),
  };
}

const NATIVE_RUN = /^work:([0-9A-HJKMNP-TV-Z]{26})\/r[1-9]\d*$/u;
const GITHUB_RUN = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)\/r[1-9]\d*$/u;

/**
 * The Work item a fleet run's session belongs to. A run id is its task's
 * key followed by `/r<n>` (`taskKey` in the orchestrator model), so the
 * anchor is read from the id the session already carries. A session whose
 * run predates those ids falls back to its recorded issue. A local session
 * has no task of its own: the Work it took over is listed under Results.
 */
export function sessionTaskAnchor(doc: SessionDoc): ItemAnchor | undefined {
  if (doc.source !== 'issue-agent') return undefined;
  for (const id of [doc.intentId, doc.runId]) {
    if (!id) continue;
    const native = NATIVE_RUN.exec(id);
    if (native) return { workId: native[1] };
    const github = GITHUB_RUN.exec(id);
    if (github) return { repo: github[1], issue: Number(github[2]) };
  }
  return doc.issueNumber === undefined
    ? undefined
    : { repo: `${doc.repo.owner}/${doc.repo.name}`, issue: doc.issueNumber };
}

/** The session's task address, through the one item address helper. */
export function sessionTaskHref(doc: SessionDoc): string | undefined {
  const anchor = sessionTaskAnchor(doc);
  return anchor && itemHref(anchor);
}

/** The page subtitle: the kind of session, its agent and its repository. */
export function sessionSubtitle(doc: SessionDoc): string {
  return [
    doc.source === 'issue-agent' ? 'Fleet run' : 'Local session',
    doc.agent,
    doc.repo && `${doc.repo.owner}/${doc.repo.name}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
