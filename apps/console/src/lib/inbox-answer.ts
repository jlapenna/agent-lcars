import 'server-only';

import { createHash } from 'node:crypto';

import {
  readFullRunMessage,
  type Run,
  type TaskId,
  taskKey,
} from '@agent-lcars/orchestrator';
import { latestRun } from '@agent-lcars/work/derive';

import type { WatchedRepo } from './github-client';
import { readGithubHumanDecision } from './github-human-decision';
import {
  type HumanChoice,
  humanDecisionFromHandoff,
  humanDecisionReply,
} from './human-ask';
import { isWorkOperatorPrincipal, type WorkContext } from './work-mint';
import { type ReplyOutcome, requestReply } from './work-reply';

/** A person's answer to the run that asked: one of its offered choices, or
 * their own instructions. The API names a choice by its label alone. */
export type InboxAnswer =
  | {
      selection: Pick<HumanChoice, 'label'> & Partial<HumanChoice>;
      fresh?: boolean;
    }
  | { text: string; fresh: boolean };

export type InboxAnswerOutcome =
  | ReplyOutcome
  | {
      ok: false;
      code: 'BAD_REQUEST';
      message: string;
    };

type Refused = Extract<InboxAnswerOutcome, { ok: false }>;

const refuse = (code: Refused['code'], message: string): Refused => ({
  ok: false,
  code,
  message,
});

function offered(
  choices: readonly HumanChoice[],
  selection: Partial<HumanChoice> | undefined,
): HumanChoice | undefined {
  return choices.find(
    ({ kind, label }) =>
      label === selection?.label &&
      (selection.kind === undefined || kind === selection.kind),
  );
}

function reply(
  work: WorkContext,
  request: {
    task: TaskId;
    text: string;
    requestId: string;
    fresh: boolean;
    githubKind?: 'pr' | 'issue';
    expectedParkedRunId?: string;
  },
): Promise<ReplyOutcome> {
  const { fresh, ...rest } = request;
  const principal = work.principal?.principal ?? '';
  return requestReply(
    work,
    {
      ...rest,
      ...(fresh && { resume: false }),
      channel: work.principal?.via === 'session' ? 'console' : 'api',
      principal,
    },
    { kind: 'work-api-reply', principal },
  );
}

/** Answers a parked GitHub item. The reply goes straight to the parked task;
 * a public comment is a separate, explicit GitHub write. */
export async function answerGithubItem(
  work: WorkContext,
  repo: WatchedRepo,
  number: number,
  runId: string,
  answer: InboxAnswer,
): Promise<InboxAnswerOutcome> {
  if (!isWorkOperatorPrincipal(work.principal))
    return refuse('FORBIDDEN', 'Work operator access is required');
  const task = { repo: `${repo.owner}/${repo.name}`, issue: number };
  const key = taskKey(task);
  const requestId = `inbox-decision:${createHash('sha256').update(runId).digest('hex')}`;
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof runId !== 'string' ||
    !runId.startsWith(`${key}/r`) ||
    !/^\d+$/.test(runId.slice(key.length + 2))
  )
    return refuse('BAD_REQUEST', 'Invalid parked run');
  let text: string;
  let githubKind: 'pr' | 'issue' | undefined;
  if ('selection' in answer) {
    const run = await work.runtime.store.readRun(runId);
    const decision =
      run && taskKey(run.task) === key
        ? await readGithubHumanDecision(work.runtime.store, run)
        : undefined;
    const choice = decision && offered(decision.choices, answer.selection);
    if (!decision || !choice)
      return refuse(
        'CONFLICT',
        'This decision changed. Refresh to see the current handoff.',
      );
    text = humanDecisionReply(decision.ask, choice);
  } else {
    if (typeof answer.text !== 'string' || !answer.text.trim())
      return refuse('BAD_REQUEST', 'Enter instructions for the agent.');
    text = answer.text.trim();
    const anchor = await work.runtime.store.readGithubAnchorProjection(task);
    // The answered run clears the label, and a repeat still gets its receipt.
    if (
      (!anchor ||
        anchor.state !== 'open' ||
        !anchor.labels.includes('status:needs-human')) &&
      !answeredBy(work, await work.runtime.store.listRuns(task), requestId)
    )
      return refuse(
        'CONFLICT',
        'This decision changed. Refresh to see the current question.',
      );
    githubKind = anchor?.kind;
  }
  // requestReply checks the latest run and label again at admission.
  return reply(work, {
    task,
    text,
    ...(githubKind && { githubKind }),
    fresh: answer.fresh === true,
    expectedParkedRunId: runId,
    requestId,
  });
}

/** Answers a parked native item, or follows up on its finished report. */
export async function answerWorkItem(
  work: WorkContext,
  workId: string,
  runId: string,
  answer: InboxAnswer,
): Promise<InboxAnswerOutcome> {
  if (!isWorkOperatorPrincipal(work.principal))
    return refuse('FORBIDDEN', 'Work operator access is required');
  const task = { workId };
  const { store } = work.runtime;
  const runs = await store.listRuns(task);
  if (runs.length === 0) return refuse('NOT_FOUND', 'No such Inbox item');
  const run = runs.find((candidate) => candidate.runId === runId);
  const asked = run?.result?.summary;
  if (!run || (asked !== 'park' && asked !== 'report'))
    return refuse('BAD_REQUEST', 'That run asked nothing and wrote no report');
  let text: string;
  if ('selection' in answer) {
    const decision = humanDecisionFromHandoff(
      await readFullRunMessage(store, run),
    );
    const choice = decision && offered(decision.choices, answer.selection);
    if (!decision || !choice)
      return refuse('BAD_REQUEST', 'That choice was not offered');
    text = humanDecisionReply(decision.ask, choice);
  } else text = answer.text.trim();
  if (!text) return refuse('BAD_REQUEST', 'Enter instructions for the agent.');
  // The page's buttons use this same key, so a retry finds its receipt.
  const requestId = `inbox-decision:${runId}`;
  // Admission itself refuses a parked run that is no longer the latest. A
  // report has no such guard, so a newer round is refused here.
  if (
    asked === 'report' &&
    latestRun(runs)?.runId !== runId &&
    !answeredBy(work, runs, requestId)
  )
    return refuse('CONFLICT', 'This report has a newer round. Read it again.');
  return reply(work, {
    task,
    text,
    fresh: answer.fresh === true,
    requestId,
    ...(asked === 'park' && { expectedParkedRunId: runId }),
  });
}

/** Whether this caller's own answer was already admitted. */
function answeredBy(
  { principal }: WorkContext,
  runs: readonly Run[],
  requestId: string,
): boolean {
  return runs.some(
    ({ params }) =>
      params?.['replyRequestId'] === requestId &&
      params['replyPrincipal'] === principal?.principal,
  );
}
