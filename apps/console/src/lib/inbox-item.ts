import 'server-only';

import { type InboxItem, workRepository } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';

import {
  type InboxCard,
  inboxCardAgent,
  inboxCardKey,
  inboxCardMetadata,
  inboxCardSignature,
  nativeReportRun,
  sessionCardTitle,
} from '../app/inbox-card';
import type { DecisionSnoozes } from './decision-snooze-contract';
import { repoKey } from './github-client';
import { humanDecisionFromHandoff, issueHumanDecision } from './human-ask';
import type { WorkPrincipal } from './work-auth';
import { isWorkOperatorPrincipal } from './work-mint';

/** One Inbox card as the API lists it, with what this caller can do to it. */
export function inboxItem(
  card: InboxCard,
  {
    principal,
    parkedRunIds,
    snoozes = {},
  }: {
    principal: WorkPrincipal | undefined;
    parkedRunIds: ReadonlySet<string>;
    snoozes?: DecisionSnoozes;
  },
): InboxItem {
  const key = inboxCardKey(card);
  const signature = inboxCardSignature(card);
  const meta = inboxCardMetadata(card);
  const agent = inboxCardAgent(card);
  const snooze = snoozes[key];
  const operates = isWorkOperatorPrincipal(principal);
  const common = {
    item: key,
    ...(meta.repo && { repository: repoKey(meta.repo) }),
    ...(agent && { agent }),
    reasons: [...meta.actionTypes],
    updatedAt: meta.updatedAt,
    waitingSince: meta.waitingSince,
    signature,
    ...(snooze?.signature === signature && { snoozedUntil: snooze.expiresAt }),
  };
  const snoozable = operates ? (['snooze'] as const) : [];
  if ('session' in card)
    return {
      ...common,
      source: 'session',
      kind: 'decision',
      title: sessionCardTitle(card),
      actions: [...snoozable],
    };
  if ('work' in card) {
    const run =
      card.kind === 'report'
        ? nativeReportRun(card.work)
        : card.work.state === 'parked'
          ? card.work.runs.at(-1)
          : undefined;
    const question =
      card.kind === 'decision' && run
        ? humanDecisionFromHandoff(run.result?.message)
        : undefined;
    return {
      ...common,
      source: 'work',
      kind: card.kind,
      title: workTitle(card.work),
      repository: workRepository(card.work.spec),
      ...(run && { runId: run.runId }),
      ...(question && {
        question: {
          ask: question.ask,
          choices: question.choices.map(({ label }) => label),
        },
      }),
      actions: [
        ...(card.canReply && run ? (['answer'] as const) : []),
        ...snoozable,
      ],
    };
  }
  const { item } = card;
  const question = issueHumanDecision(item);
  const needsHuman = item.actionTypes.includes('needs-human');
  const runId =
    item.decisionRunId && parkedRunIds.has(item.decisionRunId)
      ? item.decisionRunId
      : undefined;
  return {
    ...common,
    source: 'github',
    kind: 'decision',
    title: item.title,
    url: item.url,
    ...(runId && { runId }),
    ...(question && {
      question: {
        ask: question.ask,
        choices: question.choices.map(({ label }) => label),
      },
    }),
    actions: [
      ...(operates && runId ? (['answer'] as const) : []),
      ...snoozable,
      ...(operates && needsHuman ? (['resolve'] as const) : []),
    ],
  };
}
