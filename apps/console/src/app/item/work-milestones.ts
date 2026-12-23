import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import type { ItemRunView } from '@agent-lcars/work/derive';

import { outputHref, outputReport } from '../../lib/output-report';
import { formatDuration } from '../format';

export type TimelineRun = Pick<ItemRunView, 'runId' | 'result'> &
  Partial<Pick<ItemRunView, 'state' | 'pipeline' | 'reply'>>;

type Milestone = {
  at: string;
  headline: string;
  detail?: string;
  ref?: string;
  output?: { href: string; label: string };
  sessionId?: string;
  restoreFailureRunId?: string;
};

const changes = new Map([
  ['Job succeeded', 'The job completed successfully'],
  ['Job unsuccessful', 'The job finished unsuccessfully'],
  ['Redispatched', 'Another attempt was requested'],
  ['Resumed by event', 'An event resumed the work'],
  ['Provider fallback requested', 'LCARS requested another provider'],
  ['Provider change accepted', 'LCARS accepted a change of provider'],
  ['Provider change refused', 'LCARS declined a change of provider'],
  ['Delivery correction requested', 'The pull request needed a correction'],
  ['Run canceled', 'The attempt was canceled'],
  ['Run lost', 'The attempt ended without a result'],
  ['Run superseded', 'Newer work replaced this attempt'],
  ['Review superseded', 'A newer review replaced this one'],
  ['Waiting for dependent work', 'The agent paused to wait for related work'],
  ['Triage comment updated', 'The agent updated its triage comment'],
  ['Work item closed', 'The work item was closed'],
]);

// Quote the agent's answer as inert text. Never promote a failed worker's
// output (which can be the tail of its log) to a user-facing explanation.
function answer(message?: string) {
  const text = message?.trim().replace(/\s+/g, ' ');
  if (!text || text.length <= 200) return text;
  return text.slice(0, 200).replace(/\s+\S*$/, '') + '…';
}

// Prefer the opening finding over a heading or the source of a table.
function reportExcerpt(message?: string, title?: string) {
  const opening = message
    ?.trim()
    .replace(/^#{1,6} [^\n]*\n?/, '')
    .trimStart();
  if (!opening || /^(?:\||#|```)/.test(opening)) return title;
  return answer(opening.split(/\n\s*\n/, 1)[0]);
}

const failures = new Map([
  ['provider-capacity', 'The provider had no capacity'],
  ['provider-limit', 'The agent reached a provider limit'],
  ['runner-failed', 'The runner failed'],
  ['agent-timeout', 'The agent ran out of time'],
  ['setup-failed', 'Setup failed'],
  ['no-deliverable', 'The agent returned no deliverable'],
  ['verification-failed', 'Verification failed'],
]);

const outcomes = new Map([
  ['review', 'The agent completed its review'],
  ['pull-request', 'The agent reported a pull request'],
  ['comment', 'The agent left a comment'],
  ['no-op', 'The agent reported no changes'],
  ['merged-deliverable', 'The agent reported a merged change'],
]);

function generatedOutput(result: TimelineRun['result']) {
  if (!result?.ok || result.summary === 'no-op' || result.summary === 'park')
    return;
  if (result.summary === 'handoff-summary' && result.humanNeededActions?.length)
    return {
      headline: 'The agent generated the handoff summary',
      kind: 'summary',
    };
  if (!result.message?.trim()) return;
  if (result.summary === 'inbox-summary')
    return {
      headline: 'The agent generated the inbox summary',
      kind: 'summary',
    };
  return { headline: 'The agent generated the final output', kind: 'output' };
}

function failure(result: TimelineRun['result'], count: number) {
  if (
    result?.summary === 'summary-unavailable' &&
    result.message === 'invalid-summary'
  ) {
    if (count === 1) return 'The summary was invalid';
    return `${count === 2 ? 'Two' : count} attempts returned invalid summaries`;
  }
  const reason = failures.get(result?.summary ?? '') ?? 'The attempt failed';
  return count === 1
    ? reason
    : `${reason} ${count === 2 ? 'twice' : count + ' times'}`;
}

// Retain the order of the event log. Only a recorded automatic successor
// connects a failure to a retry, never proximity or a shared timestamp.
export function workMilestones(
  events: ItemTimelineEvent[],
  title: string,
  runs: TimelineRun[],
  {
    waitingRunId,
    hasConversation,
  }: { waitingRunId?: string; hasConversation: boolean },
) {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  // Conversation is oldest first by creation time. An older run can have
  // a higher generation than the parked run. New replies use the task's
  // next generation, so a gap in recorded history cannot resolve a wait.
  const successors = new Map<string, string>();
  let highest = 0;
  for (const [i, { runId }] of runs.entries()) {
    const generation = parseRunGeneration(runId);
    if (generation === undefined) continue;
    highest = Math.max(highest, generation);
    const next = runs[i + 1]?.runId;
    if (next === runId.replace(/\d+$/, String(highest + 1)))
      successors.set(runId, next);
  }
  const dispatched = new Map<string, string>();
  const story: Milestone[] = [];
  let retry:
    | { failedId: string; successor?: string; step: Milestone; count: number }
    | undefined;
  let decision: { successor: string; step: Milestone } | undefined;
  // Keep the individual observations in the log and show just the
  // furthest confirmed stage for each attempt in the main timeline.
  const continuity = new Map<string, ItemTimelineEvent>();
  for (const event of events) {
    if (
      event.runId &&
      [
        'Session resume requested',
        'Session archive restored',
        'Session restore failed',
        'Resumed the previous session',
        'Started fresh by request',
        'Started fresh',
      ].includes(event.label)
    )
      continuity.set(event.runId, event);
  }
  let requested = false;
  let jobRequested = false;
  for (const event of events) {
    const { at, runId, label, detail } = event;
    const run = runId ? byId.get(runId) : undefined;
    const result = run?.result;
    const add = (headline: string, description?: string, ref?: string) => {
      const step = { at, headline, detail: description, ref };
      story.push(step);
      return step;
    };
    if (label === 'Work item closed') decision = undefined;
    if (run && (label === 'Run succeeded' || label === 'Run failed')) {
      const report = outputReport(run);
      if (report && result?.ok === (label === 'Run succeeded')) {
        const step: Milestone = add(
          report.headline,
          reportExcerpt(result.message, report.title),
          result.ref,
        );
        step.output = report;
        retry = undefined;
        continue;
      }
    }
    if (runId && continuity.get(runId) === event) {
      const description =
        label === 'Session resume requested'
          ? 'Restore unconfirmed.'
          : label === 'Session archive restored'
            ? 'Activity in the previous session is unconfirmed.'
            : detail;
      story.push({
        at,
        headline: label,
        detail: description,
        sessionId: event.sessionId,
        ...(label === 'Session restore failed' && {
          restoreFailureRunId: runId,
        }),
      });
      continue;
    }
    switch (label) {
      case 'Manual job requested':
      case 'Scheduled job requested':
        jobRequested = true;
        add(
          label === 'Manual job requested'
            ? 'A manual run was requested'
            : 'The schedule triggered this run',
          title,
        );
        break;
      case 'Manual job skipped':
      case 'Scheduled job skipped':
        add(
          label === 'Manual job skipped'
            ? 'A manual run was skipped'
            : 'A scheduled run was skipped',
          detail,
        );
        break;
      case 'Job profile fallback':
        jobRequested = true;
        add('The job switched execution profiles', detail);
        break;
      case 'Run requested':
      case 'Run admitted':
        if (requested) add('Another attempt was requested');
        else if (!jobRequested)
          add(
            label === 'Run admitted'
              ? 'LCARS accepted the work'
              : 'Work was requested',
            title,
          );
        requested = true;
        break;
      case 'Dispatched':
        if (runId) dispatched.set(runId, at);
        break;
      case 'Runner claimed work': {
        const start = runId && dispatched.get(runId);
        if (!start) break;
        dispatched.delete(runId);
        const seconds = (Date.parse(at) - Date.parse(start)) / 1000;
        if (seconds >= 60)
          add(`A runner picked up the work after ${formatDuration(seconds)}`);
        break;
      }
      case 'Provider process started':
        if (run?.state === 'running' && !continuity.has(run.runId))
          add('The agent started working');
        break;
      case 'Run failed': {
        if (
          runId &&
          continuity.get(runId)?.label === 'Session restore failed' &&
          result?.summary === 'runner-failed'
        )
          break;
        const previous = retry && byId.get(retry.failedId)?.result;
        const repeated =
          retry &&
          runId &&
          retry.successor === runId &&
          retry.step === story.at(-1) &&
          retry.step.at.slice(0, 10) === at.slice(0, 10) &&
          previous?.summary === result?.summary &&
          previous?.message === result?.message;
        if (retry && runId && repeated) {
          retry.count++;
          retry.failedId = runId;
          delete retry.successor;
          retry.step.headline = failure(result, retry.count);
          retry.step.detail = 'LCARS retried automatically.';
          retry.step.at = at;
        } else {
          const step = add(failure(result, 1));
          retry = runId ? { failedId: runId, step, count: 1 } : undefined;
        }
        break;
      }
      case 'Automatic retry requested': {
        const generation = retry && parseRunGeneration(retry.failedId);
        if (
          retry &&
          runId &&
          generation !== undefined &&
          parseRunGeneration(runId) === generation + 1 &&
          retry.step.at.slice(0, 10) === at.slice(0, 10) &&
          retry.step === story.at(-1)
        ) {
          retry.step.detail =
            retry.count === 1
              ? 'LCARS retried automatically.'
              : 'LCARS retried automatically after each failure.';
          retry.successor = runId;
        } else add('LCARS requested an automatic retry');
        break;
      }
      case 'Waiting for a reply': {
        const step = add(
          runId && runId === waitingRunId
            ? 'Waiting for a decision'
            : 'The agent paused for a decision',
          answer(result?.message) ||
            answer(result?.humanNeededActions?.[0]?.text),
        );
        const successor = runId && successors.get(runId);
        decision = successor ? { successor, step } : undefined;
        break;
      }
      case 'Reply received': {
        if (decision && decision.successor === runId) {
          const seconds =
            (Date.parse(at) - Date.parse(decision.step.at)) / 1000;
          decision.step.headline = `The agent waited for a decision (${formatDuration(seconds)})`;
          const reply = hasConversation && answer(run?.reply);
          add('A reply resumed the work', reply ? `“${reply}”` : undefined);
        } else add('A reply started a follow-up');
        decision = undefined;
        break;
      }
      case 'Run succeeded': {
        const output = generatedOutput(result);
        const step: Milestone = add(
          outcomes.get(result?.summary ?? '') ??
            output?.headline ??
            (result?.ref
              ? 'The agent shared a deliverable'
              : 'The agent finished this attempt'),
          answer(result?.message),
          result?.ref,
        );
        if (output && runId) {
          step.output = {
            href: outputHref(runId),
            label: result?.messageOverflow
              ? 'Read preview'
              : `Read full ${output.kind}`,
          };
        }
        break;
      }
      case 'Delivery waiting':
        add(
          detail
            ? `Pull request ${detail} was waiting to merge`
            : 'A pull request was waiting to merge',
        );
        break;
      case 'Delivery complete':
        add(detail ? `Pull request ${detail} merged` : 'A pull request merged');
        break;
      default: {
        const headline = changes.get(label);
        if (headline) add(headline);
      }
    }
  }
  return story;
}
