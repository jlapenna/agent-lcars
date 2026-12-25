import type { RunResult } from '@agent-lcars/orchestrator';
import { type SessionAttentionNeed, workRepository } from '@agent-lcars/work';
import { type WorkSummary, workTitle } from '@agent-lcars/work/derive';
import type { ReactNode } from 'react';

import type { ActionType } from '../lib/action-items';
import type { CliSession } from '../lib/cli-sessions';
import { repoDisplayName, repoItemKey } from '../lib/watched-repo';
import type { BoardCard } from './board-card';
import { actionTypeMeta, queueReasonFor } from './queue-reason';
import { pipelineForSessionAgent } from './run-view-filters';

export interface NativeDecisionCard {
  /** A verified automatic wait, retained only when this item is selected. */
  waitingOnEvent?: { key: string; kind: string; subscriptionId: string };
  decisionSummary?: ReactNode;
  trajectorySessionId?: string;
  trajectorySnapshotId?: string;
  humanNeededActions?: RunResult['humanNeededActions'];
  work: WorkSummary & { anchor: { workId: string } };
  /** `decision` waits on a human answer; `report` is a finished read-only
   * result (#2845) shown until dismissed or older than the report window. */
  kind: 'decision' | 'report';
  /** Listed in the Inbox. A selected item that no longer needs a human
   * decision stays readable with false, including an automatic event wait. */
  queued: boolean;
  canReply: boolean;
  /** The parked question or report rendered as Markdown on the server, so
   * the interactive detail pane does not carry the parser. */
  question?: ReactNode;
}

/** Dismissing a report snoozes it for the longest snooze. A finished report
 * stays in the Inbox exactly that long after it settles, so a dismissed one
 * ages out before the snooze could expire and never returns. */
export const REPORT_DISMISS_MINUTES = 10_080;
export const REPORT_INBOX_WINDOW_MS = REPORT_DISMISS_MINUTES * 60_000;

type NativeWork = Pick<WorkSummary, 'state' | 'runs'>;

/** The run whose final message is a done item's report, if it has one. */
export function nativeReportRun(work: NativeWork) {
  const latest = work.runs.at(-1);
  return work.state === 'done' && latest?.result?.summary === 'report'
    ? latest
    : undefined;
}

/**
 * A workstation session waiting on its operator, as its own host reports it
 * (docs/console-information-architecture.md, "Local sessions that need
 * you"). It is answered in its terminal, never from the Inbox.
 */
export interface SessionAttentionCard {
  session: CliSession;
  /** The host that reported the wait, from its verified identity. */
  host: string;
  /** `blocked`: an approval or question dialog. `waiting`: a finished turn
   * nobody has looked at. */
  attention: SessionAttentionNeed;
  /** When the session entered that state. */
  since: string;
  /** The session set its own title (`lcars session title`). A title its
   * harness inferred or generated comes from the conversation, so only a
   * declared one may leave the Inbox for an OS notification. */
  titleDeclared?: true;
  /** The session's preview, rendered on the server: its live view link is
   * built from deployment configuration the browser does not hold. */
  detail?: ReactNode;
  /** The session's pane in its host's viewer, built on the server like
   * `detail`. Absent when there is nothing live to open. */
  liveViewUrl?: string;
}

export type InboxCard = BoardCard | NativeDecisionCard | SessionAttentionCard;

export const SESSION_CARD_KEY_PREFIX = 'session:';

/** A transcript id is a routing key, not a label. */
export function sessionCardTitle(card: SessionAttentionCard): string {
  return card.session.title ?? card.session.branch ?? `Session on ${card.host}`;
}

/** What a blocked session asks, when its harness reported it. */
export function sessionCardAsk(card: SessionAttentionCard): string | undefined {
  return card.attention === 'blocked' ? card.session.blocked?.ask : undefined;
}

/** What an OS notification may call the session: the title it declared,
 * else its repository and host. Never a title taken from its messages, nor
 * its branch, which can carry a private topic. */
export function sessionCardNotificationTitle(
  card: SessionAttentionCard,
): string {
  if (card.titleDeclared && card.session.title) return card.session.title;
  return card.session.repo
    ? `${repoDisplayName(card.session.repo)} session on ${card.host}`
    : `Session on ${card.host}`;
}

export function sessionCardReason(card: SessionAttentionCard) {
  return card.attention === 'blocked'
    ? ('session-blocked' as const)
    : ('session-waiting' as const);
}

/** The agent a decision belongs to: a native item's pipeline, a session's
 * harness as its pipeline, or the GitHub anchor's `agent:*` label. */
export function inboxCardAgent(card: InboxCard): string | undefined {
  if ('session' in card) return pipelineForSessionAgent(card.session.agent);
  if ('work' in card) return card.work.spec.pipeline;
  return card.item.labels
    .find((label) => label.startsWith('agent:'))
    ?.slice('agent:'.length);
}

export function inboxCardKey(card: InboxCard): string {
  if ('session' in card)
    return `${SESSION_CARD_KEY_PREFIX}${card.session.sessionId}`;
  return 'work' in card
    ? card.work.id
    : repoItemKey(card.item.repo, card.item.number);
}

/** Any new human activity or derived CI/action classification interrupts the
 * old snooze. Native decisions also bind to the latest parked run, and
 * native reports to their report run. A session's snooze binds to that one
 * wait: its next dialog or finished turn brings it back. */
export function inboxCardSignature(card: InboxCard): string {
  if ('session' in card) return [card.attention, card.since].join('|');
  if ('work' in card) {
    const report = card.kind === 'report' && nativeReportRun(card.work);
    // Bound to the report's own run: only a new report brings back a
    // dismissed one, not later bookkeeping on the item.
    if (report) return [report.runId, report.updatedAt, 'report'].join('|');
    const parked = nativeDecisionRun(card.work);
    return [
      card.work.updatedAt,
      parked?.runId ?? '',
      parked?.updatedAt ?? '',
      'needs-human',
    ].join('|');
  }
  return [
    card.item.updatedAt,
    [...card.item.actionTypes].sort().join('+'),
    card.item.ciRunning ? 'ci' : '',
  ].join('|');
}

/** When a native card last changed for its reader: a report's own run, since
 * a later spec edit advances `work.updatedAt` without touching the report. */
export function nativeCardTime(card: NativeDecisionCard): string {
  return (
    (card.kind === 'report' && nativeReportRun(card.work)?.updatedAt) ||
    card.work.updatedAt
  );
}

/** The current question, report or outcome for a bookmarked selection. */
export function nativeCardText(card: NativeDecisionCard): string {
  if (card.kind === 'report')
    return nativeReportRun(card.work)?.result?.message ?? '';
  if (card.work.state === 'parked') return nativeDecisionQuestion(card.work);
  // A bookmarked decision can outlive the wait. Never replay an older park
  // as the question or answer for the round now in progress.
  const latest = card.work.runs.at(-1)?.result;
  return latest?.summary === 'park' ? '' : (latest?.message ?? '');
}

export function nativeDecisionRun(work: NativeWork) {
  return work.runs.findLast((run) => run.result?.summary === 'park');
}

export function inboxDecisionRunId(card: InboxCard): string | undefined {
  if ('session' in card) return undefined;
  return 'work' in card
    ? card.kind === 'decision' && !card.waitingOnEvent
      ? card.work.runs.at(-1)?.runId
      : undefined
    : card.item.decisionRunId;
}

export function nativeDecisionQuestion(
  work: NativeDecisionCard['work'],
): string {
  return (
    nativeDecisionRun(work)?.result?.message ??
    'Agent parked without a question. Open the item from its title for context.'
  );
}

/** Server Markdown is detail-pane content: a queue row renders a title and
 * meta, never a body. Only the detail pane shows the parsed question/description.
 * So the rendered Markdown should ride only with the card the detail will show.
 * When a decision is selected (`?item=`) the rest of the list is hidden rows
 * the selected decision's interaction must not wait behind, so the only key
 * that needs Markdown is the selected one. While browsing there is no selected
 * decision — the detail follows client-side filtering, so which card the detail
 * will show is not knowable server-side and every card keeps its Markdown. */
export function inboxDetailMarkdownKeys(
  selectedItemKey?: string,
): Set<string> | 'all' {
  return selectedItemKey === undefined ? 'all' : new Set([selectedItemKey]);
}

export function inboxCardMetadata(card: InboxCard): {
  /** Absent for a session that runs outside a watched repository. */
  repo?: { owner: string; name: string };
  updatedAt: string;
  waitingSince: string;
  actionTypes: readonly ActionType[];
  rank: number;
  search: string;
} {
  if ('session' in card) {
    const { session } = card;
    const reason = sessionCardReason(card);
    return {
      ...(session.repo && { repo: session.repo }),
      updatedAt: card.since,
      waitingSince: card.since,
      actionTypes: [reason],
      rank: actionTypeMeta(reason).rank,
      search: [
        sessionCardTitle(card),
        session.status,
        session.repo && repoDisplayName(session.repo),
        session.repo && `${session.repo.owner}/${session.repo.name}`,
        card.host,
        session.branch,
      ]
        .filter(Boolean)
        .join(' '),
    };
  }
  if ('work' in card) {
    const [owner, name] = workRepository(card.work.spec).split('/');
    return {
      repo: { owner, name },
      updatedAt: nativeCardTime(card),
      waitingSince: nativeCardTime(card),
      actionTypes: [card.kind === 'report' ? 'report-ready' : 'needs-human'],
      rank: card.kind === 'report' ? actionTypeMeta('report-ready').rank : 0,
      search: `${card.work.id} ${workTitle(card.work)} ${workRepository(card.work.spec)} ${nativeCardText(card)}`,
    };
  }
  return {
    repo: card.item.repo,
    updatedAt: card.item.updatedAt,
    /** When the decision entered the queue; see ActionItem.decisionSince. */
    waitingSince: card.item.decisionSince ?? card.item.updatedAt,
    actionTypes: card.item.actionTypes,
    rank: queueReasonFor(card.item)?.rank ?? Number.MAX_SAFE_INTEGER,
    search: `${card.item.title} #${card.item.number} ${card.item.author ?? ''} ${card.item.labels.join(' ')}`,
  };
}
