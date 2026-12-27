import { isDeepStrictEqual } from 'node:util';

import {
  compilePresentation,
  compileScreen,
  type FormValues,
  type Interaction,
  type InteractionView,
  invalidField,
  offersAction,
  summarizePresentation,
  type UpdateBlock,
  type WorkForm,
  type WorkPresentation,
} from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';

import { humanDecisionFromHandoff } from './human-ask';

/** When an agent took the run. A queued run has only been waiting. */
export function claimedAt(run: {
  createdAt: string;
  queue?: { claimedAt?: string };
}): string | undefined {
  return run.queue ? run.queue.claimedAt : run.createdAt;
}

export interface Answer {
  requestId: string;
  actor: string;
  channel: 'slack' | 'console';
  values: FormValues;
  action?: string;
}
export interface ConversationState {
  runId: string;
  form?: WorkForm;
  answer?: Answer;
  seen?: boolean;
  retired?: string[];
  update?: {
    runId?: string;
    requestId: string;
    text?: string;
    presentation?: WorkPresentation;
    blocks?: UpdateBlock[];
  };
  notes?: { requestId: string; actor: string; text: string }[];
}

export function updateSummaryText(
  update: ConversationState['update'],
): string | undefined {
  if (!update) return undefined;
  return (
    update.text ??
    (update.presentation
      ? summarizePresentation(update.presentation)
      : undefined)
  );
}

export function conflict(
  message = 'This question has changed. Refresh the Work item.',
): never {
  throw new ORPCError('CONFLICT', { message });
}

export function transition(
  current: ConversationState,
  input: Interaction,
  actor: string,
  state: string,
): ConversationState {
  const running = state === 'running';
  switch (input.op) {
    case 'ask': {
      if (!running) conflict();
      const form =
        'surface' in input.form ? compileScreen(input.form) : input.form;
      if (current.form?.requestId === form.requestId) {
        if (!isDeepStrictEqual(current.form, form))
          conflict('Question ID already used.');
        return current;
      }
      if (current.retired?.includes(form.requestId))
        conflict('Question ID already used.');
      if (current.form && !current.seen)
        conflict('Read the previous answer before asking another question.');
      return {
        runId: current.runId,
        form,
        ...(current.form
          ? { retired: [...(current.retired ?? []), current.form.requestId] }
          : {}),
        ...(current.notes ? { notes: current.notes } : {}),
        ...(current.update ? { update: current.update } : {}),
      };
    }
    case 'say': {
      if (!running) conflict();
      const presentation = input.surface
        ? compilePresentation(input.surface)
        : undefined;
      const sameRound =
        (current.update?.runId ?? current.runId) === current.runId;
      if (sameRound && current.update?.requestId === input.requestId) {
        if (
          current.update.text !== input.text ||
          !isDeepStrictEqual(current.update.presentation, presentation) ||
          current.update.blocks !== undefined
        )
          conflict();
        return current;
      }
      return {
        ...current,
        update: {
          runId: current.runId,
          requestId: input.requestId,
          ...(input.text ? { text: input.text } : {}),
          ...(presentation ? { presentation } : {}),
        },
      };
    }
    case 'inbox':
      if (!input.ack) return current;
      if (!current.answer || current.form?.requestId !== input.ack) conflict();
      return current.answer && !current.seen
        ? { ...current, seen: true }
        : current;
    case 'answer':
    case 'slack-answer': {
      const form = current.form;
      if (
        !form ||
        current.runId !== input.runId ||
        form.requestId !== input.questionId
      )
        conflict();
      if (!running && state !== 'parked') conflict();
      if (!offersAction(form, input.action))
        throw new ORPCError('BAD_REQUEST', {
          message: 'Choose one of the offered answers.',
        });
      const bad = invalidField(form, input.values, input.action);
      if (bad)
        throw new ORPCError('BAD_REQUEST', {
          message: 'Check the field ' + bad + '.',
        });
      const answer: Answer = {
        requestId: input.requestId,
        actor,
        channel: input.op === 'answer' ? 'console' : 'slack',
        values: input.values,
        ...(input.action ? { action: input.action } : {}),
      };
      if (current.answer) {
        if (!isDeepStrictEqual(answer, current.answer))
          conflict('Already answered. Refresh the Work item.');
        return current;
      }
      return { ...current, answer };
    }
    case 'slack-reply': {
      if (!running) conflict('Open this item in the Console to continue.');
      const notes = current.notes ?? [];
      if (notes.some((n) => n.requestId === input.requestId)) return current;
      if (notes.length >= 32)
        conflict('Input limit reached. Open this item in the Console.');
      return {
        ...current,
        notes: [
          ...notes,
          { requestId: input.requestId, actor, text: input.text },
        ],
      };
    }
    default:
      return current;
  }
}

// Only the decision header is public. The rest of a run's handoff can
// include diagnostic output or private context meant for Console.
function slackPause(handoff?: string) {
  const decision = humanDecisionFromHandoff(handoff);
  if (decision) {
    const { ask, choices } = decision;
    if (choices[0]?.kind === 'approval')
      return ask + '\nReview the approval in LCARS.';
    if (!choices.length) return ask;
    return [
      ask,
      ...choices.map((choice) => '• ' + choice.label),
      'Reply in this thread with your choice.',
    ].join('\n');
  }
  if (handoff?.trimStart().startsWith('Waiting on event:'))
    return 'The agent is waiting for an external event. View the work item for details.';
  return 'The agent paused without a public request. View the work item for details.';
}

export function project(
  id: string,
  state: string,
  record: ConversationState,
  op: Interaction['op'],
  handoff?: string,
): InteractionView & { pause?: string } {
  const { runId, form, answer, update, notes } = record;
  const slack = op.startsWith('slack-');
  const showUpdate = !slack || (update?.runId ?? runId) === runId;
  const paused =
    op === 'slack-view' && state === 'parked' && (!form || record.seen);
  return {
    id,
    state,
    runId,
    ...(form && (answer || state === 'running' || state === 'parked')
      ? { form }
      : {}),
    ...(answer
      ? {
          answeredBy: slack ? answer.channel : answer.actor,
          ...(slack
            ? {}
            : {
                values: answer.values,
                ...(answer.action ? { action: answer.action } : {}),
              }),
        }
      : {}),
    ...(showUpdate && update?.text ? { update: update.text } : {}),
    ...(showUpdate && update?.presentation
      ? { presentation: update.presentation }
      : {}),
    ...(showUpdate && update?.blocks ? { blocks: update.blocks } : {}),
    ...(paused ? { pause: slackPause(handoff) } : {}),
    ...(op === 'inbox' && notes
      ? { notes: notes.map(({ actor, text }) => ({ actor, text })) }
      : {}),
  };
}
