import { isDeepStrictEqual } from 'node:util';

import {
  type FormValues,
  type Interaction,
  type InteractionView,
  invalidField,
  type WorkForm,
} from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';

export interface Answer {
  requestId: string;
  actor: string;
  channel: 'slack' | 'console';
  values: FormValues;
}
export interface ConversationState {
  runId: string;
  form?: WorkForm;
  answer?: Answer;
  seen?: boolean;
  retired?: string[];
  update?: { requestId: string; text: string };
  notes?: { requestId: string; actor: string; text: string }[];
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
    case 'ask':
      if (!running) conflict();
      if (current.form?.requestId === input.form.requestId) {
        if (!isDeepStrictEqual(current.form, input.form))
          conflict('Question ID already used.');
        return current;
      }
      if (current.retired?.includes(input.form.requestId))
        conflict('Question ID already used.');
      if (current.form && !current.seen)
        conflict('Read the previous answer before asking another question.');
      return {
        runId: current.runId,
        form: input.form,
        ...(current.form
          ? { retired: [...(current.retired ?? []), current.form.requestId] }
          : {}),
        ...(current.notes ? { notes: current.notes } : {}),
        ...(current.update ? { update: current.update } : {}),
      };
    case 'say':
      if (!running) conflict();
      if (current.update?.requestId === input.requestId) {
        if (current.update.text !== input.text) conflict();
        return current;
      }
      return {
        ...current,
        update: { requestId: input.requestId, text: input.text },
      };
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
      const bad = invalidField(form, input.values);
      if (bad)
        throw new ORPCError('BAD_REQUEST', {
          message: 'Check the field ' + bad + '.',
        });
      const answer: Answer = {
        requestId: input.requestId,
        actor,
        channel: input.op === 'answer' ? 'console' : 'slack',
        values: input.values,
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

export function project(
  id: string,
  state: string,
  record: ConversationState,
  op: Interaction['op'],
): InteractionView {
  const { runId, form, answer, update, notes } = record;
  const slack = op.startsWith('slack-');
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
          ...(slack ? {} : { values: answer.values }),
        }
      : {}),
    ...(update ? { update: update.text } : {}),
    ...(op === 'inbox' && notes
      ? { notes: notes.map(({ actor, text }) => ({ actor, text })) }
      : {}),
  };
}
