import type { ItemView } from '@agent-lcars/work/derive';

import type { ActionItem } from '../../lib/action-items';
import {
  isConsoleReply,
  stripConsoleReplyMarker,
} from '../../lib/console-reply-marker';
import { humanDecisionFromHandoff } from '../../lib/human-ask';
import type { Question } from './parked-question';

// Display only. The stricter first-line parser still owns actionable choices
// for the Inbox and external channels. Never turn embedded prose into approval.
export function parkedQuestion(
  item: ActionItem,
  history: ItemView | undefined,
  login?: string,
): Question | undefined {
  const run = history?.runs.at(-1);
  if (
    !item.actionTypes.includes('needs-human') ||
    history?.state !== 'parked' ||
    run?.state !== 'finished' ||
    !run.result?.ok ||
    run.result.summary !== 'park'
  )
    return;
  const message = run.result.message?.trim() ?? '';
  const paragraphs = message.split(/\r?\n(?:[ \t]*\r?\n)+/);
  const questionIndex = paragraphs.findIndex((p) => /^Human ask:/i.test(p));
  const prompt =
    questionIndex < 0
      ? undefined
      : humanDecisionFromHandoff(
          [paragraphs[questionIndex], paragraphs[questionIndex + 1]].join('\n'),
        );
  const comment =
    login &&
    item.lastCommentAuthor?.toLowerCase() === login.toLowerCase() &&
    item.lastCommentCreatedAt &&
    Date.parse(item.lastCommentCreatedAt) > Date.parse(run.updatedAt) &&
    item.lastCommentBody &&
    isConsoleReply(item.lastCommentBody)
      ? stripConsoleReplyMarker(item.lastCommentBody)
      : undefined;
  return {
    runId: run.runId,
    ask:
      prompt?.ask ||
      message ||
      'Review the latest turn and tell the agent how to proceed.',
    options: prompt?.choices.map((c) => c.label) ?? [],
    comment,
  };
}
