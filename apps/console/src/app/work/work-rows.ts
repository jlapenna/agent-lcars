import { workRepository } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';

import type { ActionItem } from '../../lib/action-items';
import { queueReasonFor } from '../queue-reason';
import type { queueEntry, Tier } from './work-queue';

/** Rows of In progress and of Results that Overview shows before linking
 *  to the full queue. Needs you is never shortened. */
export const OVERVIEW_ROWS = 5;

export interface WorkRow {
  id: string;
  tier: Tier;
  /** Leads a quiet row and labels a Needs you row. */
  state: string;
  title: string;
  /** The question asked or the check that failed. Only Needs you rows
   *  have one; without it the title leads. */
  lead?: string;
  preview?: string;
  project: string;
  updated: string;
  /** Only Needs you rows offer an action. */
  action?: string;
  /** An agent is working on it now. */
  live: boolean;
  /** When a scheduled task starts; shown in place of its last activity. */
  startAt?: string;
}

/** Stands in for an inline code span while formatting is removed. */
const CODE = '\uE000';

/** A line without its Markdown formatting. Only a matched pair around
 *  words counts as formatting. Everything else is text and stays: `_id`,
 *  `foo_bar`, `2 * 3`, a glob, `**kwargs`, anything in a code span. */
function plainLine(line: string) {
  if (/^\s*(?:```|~~~)/.test(line)) return '';
  const spans: string[] = [];
  return (
    line
      .replaceAll(CODE, '')
      // Block markers: headings, quotes, list bullets, numbered items.
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/`([^`]+)`/g, (_, code: string) => {
        spans.push(code);
        return CODE;
      })
      .replace(/!?\[([^[\]]{0,300})\]\([^()]{0,2000}\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(
        /(?<![\p{L}\p{N}*])(\*{1,3}|~~)(?=[\p{L}\p{N}\uE000])(.*?)(?<=[\p{L}\p{N}.!?:)\uE000])\1(?![\p{L}\p{N}*])/gu,
        '$2',
      )
      .replaceAll(CODE, () => spans.shift() ?? '')
      .trim()
  );
}

/** One line of the agent's own words for a list row, or nothing when the
 *  text is a command, a bare link or only markup. */
export function preview(text?: string): string | undefined {
  // A row shows 240 characters. Bound the input first: a comment body can
  // be long and is written by whoever can comment.
  const plain = text
    ?.slice(0, 2000)
    .split('\n')
    .map(plainLine)
    // Keep lines with words in them that are not a slash command.
    .filter(
      (line) =>
        /[\p{L}\p{N}]/u.test(line) && !/^\/[a-z][\w-]*(?:\s|$)/.test(line),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain ? plain.slice(0, 240) : undefined;
}

function checksLead(checks: ActionItem['failingChecks']) {
  if (!checks?.length) return undefined;
  const [first, ...rest] = checks;
  return rest.length
    ? `${checks.length} checks failed: ${first.name} and ${rest.length} more`
    : 'Check failed: ' + first.name;
}

/** A pull request's own state, most urgent first. */
export function pullState(item: ActionItem) {
  // `status:blocked` holds the merge whatever the checks say, so it is the
  // reason the pull request is still open.
  return item.actionTypes.includes('blocked')
    ? 'Blocked'
    : item.failingChecks?.length
      ? 'Checks failed'
      : item.draft
        ? 'Draft'
        : item.ciRunning
          ? 'Checks running'
          : 'Open';
}

export function nativeRow({
  item,
  run,
  label,
  group,
  scheduled,
}: ReturnType<typeof queueEntry>): WorkRow {
  const base = {
    id: item.id,
    tier: group,
    title: workTitle(item),
    project: workRepository(item.spec) || item.spec.pipeline,
    updated: item.updatedAt,
  };
  if (group === 'review') {
    // A parked run's message is its question. A failed run's last message
    // is whatever the agent was saying when it stopped, so the task leads.
    const message = preview(run?.result?.message);
    const parked = item.state === 'parked';
    return {
      ...base,
      state: label,
      lead: parked ? message : undefined,
      preview: parked ? undefined : message,
      // The row only opens the task, so it never claims to retry it.
      action: parked ? 'Answer' : 'Review',
      live: false,
    };
  }
  if (scheduled)
    return { ...base, state: label, live: false, startAt: scheduled };
  if (group === 'active')
    return {
      ...base,
      state: !run?.queue
        ? label
        : run.queue.providerProcessStartedAt
          ? 'Running'
          : 'Queued',
      // The latest message here is the person's reply, not the agent's.
      live: true,
    };
  return {
    ...base,
    state: label,
    // A report opens with its own title: the row already names it.
    preview: label === 'Report' ? undefined : preview(run?.result?.message),
    live: false,
  };
}

export function anchorRow({
  id,
  item,
  review,
  live,
}: {
  id: string;
  item: ActionItem;
  review: boolean;
  live: boolean;
}): WorkRow {
  const base = {
    id,
    title: item.title,
    project: id,
    updated: item.updatedAt,
    live,
  };
  if (!review)
    return {
      ...base,
      tier: 'active',
      state: live
        ? 'Agent working'
        : item.kind === 'pr'
          ? pullState(item)
          : 'In progress',
    };
  const lead =
    preview(item.humanDecision?.ask) ??
    preview(item.silentErrorDiagnosis) ??
    checksLead(item.failingChecks);
  return {
    ...base,
    tier: 'review',
    state: queueReasonFor(item)?.label ?? 'Review',
    lead,
    preview: lead ? undefined : preview(item.lastCommentBody),
    action: item.actionTypes.includes('needs-human') ? 'Answer' : 'Review',
  };
}

/** Running work first, then the most recently updated. Needs you keeps the
 *  order the review queue steps through. */
export function byActivity(a: WorkRow, b: WorkRow) {
  return Number(b.live) - Number(a.live) || b.updated.localeCompare(a.updated);
}
