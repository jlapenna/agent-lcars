import type { ItemView } from '@agent-lcars/work/derive';

import type { ActionItem } from '../../lib/action-items';
import {
  isConsoleReply,
  stripConsoleReplyMarker,
} from '../../lib/console-reply-marker';
import { humanDecisionFromHandoff } from '../../lib/human-ask';
import type { Question } from './parked-question';

export function githubAttention(item: ActionItem, history?: ItemView) {
  if (item.silentErrorDiagnosis) return item.silentErrorDiagnosis;
  const latest = history?.runs.at(-1);
  if (latest && history?.state === 'running') return;
  if (history?.state === 'failed')
    return (
      latest?.result?.message?.trim() ||
      (latest?.state === 'lost'
        ? 'The agent lost contact before finishing. Review the latest turn before restarting.'
        : 'The run failed. Review the latest turn before restarting.')
    );
  if (!item.actionTypes.includes('needs-human')) return;
  return (
    item.humanDecision?.ask ||
    (item.lastCommentBody && stripConsoleReplyMarker(item.lastCommentBody)) ||
    latest?.result?.message ||
    'Review the conversation and reply on GitHub.'
  );
}

function displayDecision(message: string) {
  const paragraphs = message.split(/\r?\n(?:[ \t]*\r?\n)+/);
  const index = paragraphs.findIndex((p) => /^Human ask:/i.test(p));
  if (index < 0) return;
  // Only unwrap the question. Leave options and any trailing text on their own lines.
  const [question, ...options] = paragraphs[index].split(
    /\r?\n(?=Human (?:option|approval):)/i,
  );
  return humanDecisionFromHandoff(
    [
      question.replace(/\r?\n[ \t]*/g, ' '),
      ...options,
      paragraphs[index + 1],
    ].join('\n'),
  );
}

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
  const prompt = displayDecision(message);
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
