import {
  type FormValues,
  type InteractionView,
  invalidField,
  type WorkForm,
} from '@agent-lcars/work';
import { z } from 'zod';

const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
const section = (text: string) => ({ type: 'section', text: plain(text) });

export function slackCard(view: InteractionView, url: string) {
  const text = 'LCARS · ' + view.state;
  const blocks: object[] = [section(text)];
  if (view.update) blocks.push(section(view.update));
  const elements: object[] = [];
  if (view.form) {
    blocks.push(section(view.form.prompt));
    if (view.answeredBy)
      blocks.push(section('Answer received via ' + view.answeredBy + '.'));
    else
      elements.push({
        type: 'button',
        text: plain('Answer'),
        action_id: 'lcars_answer',
        style: 'primary',
        value: JSON.stringify([view.runId, view.form.requestId]),
      });
  }
  elements.push(
    {
      type: 'button',
      text: plain('Status'),
      action_id: 'lcars_status',
      value: view.id,
    },
    {
      type: 'button',
      text: plain('Open in LCARS'),
      action_id: 'lcars_open',
      url: url + '/work/' + view.id,
    },
  );
  return {
    text,
    blocks: [...blocks, { type: 'actions', elements }],
    unfurl_links: false,
    unfurl_media: false,
  };
}

function control(f: WorkForm['fields'][number]) {
  const options = (f.options ?? ['Yes', 'No']).map((label, i) => ({
    text: plain(label),
    value: String(i),
  }));
  switch (f.kind) {
    case 'choice':
    case 'boolean':
      return { type: 'static_select', options };
    case 'multiple':
      return { type: 'checkboxes', options };
    case 'date':
      return { type: 'datepicker' };
    case 'number':
      return { type: 'number_input', is_decimal_allowed: true };
    case 'text':
      return { type: 'plain_text_input', multiline: true, max_length: 500 };
  }
}

export function slackModal(form: WorkForm, metadata: string) {
  return {
    type: 'modal',
    callback_id: 'lcars_answer',
    private_metadata: metadata,
    title: plain('Answer LCARS'),
    submit: plain('Submit answer'),
    close: plain('Cancel'),
    blocks: [
      section(form.prompt),
      ...form.fields.map((f) => ({
        type: 'input',
        block_id: f.id,
        label: plain(f.label),
        optional: !f.required,
        element: { action_id: 'value', ...control(f) },
      })),
    ],
  };
}

const option = z.object({ value: z.string().regex(/^\d$/u) });
const fields = z.record(
  z.string(),
  z.object({
    value: z.object({
      selected_option: option.nullish(),
      selected_options: z.array(option).nullish(),
      value: z.string().nullish(),
      selected_date: z.string().nullish(),
    }),
  }),
);

export function slackValues(form: WorkForm, raw: unknown) {
  const data = fields.safeParse(raw);
  const values: FormValues = {};
  const first = form.fields[0]?.id ?? '';
  if (
    !data.success ||
    Object.keys(data.data).some((k) => !form.fields.some((f) => f.id === k))
  )
    return { error: first };
  for (const f of form.fields) {
    const field = data.data[f.id]?.value;
    if (!field) continue;
    if (f.kind === 'multiple') {
      const selected = field.selected_options ?? [];
      if (selected.length)
        values[f.id] = selected.map((x) => f.options?.[Number(x.value)] ?? '');
    } else if (f.kind === 'choice' || f.kind === 'boolean') {
      const index = field.selected_option?.value;
      if (index === undefined) continue;
      if (f.kind === 'boolean' && index !== '0' && index !== '1')
        return { error: f.id };
      values[f.id] =
        f.kind === 'boolean'
          ? index === '0'
          : (f.options?.[Number(index)] ?? '');
    } else {
      const v = f.kind === 'date' ? field.selected_date : field.value;
      if (!v) continue;
      if (!v.trim() || v.length > 500) return { error: f.id };
      values[f.id] = f.kind === 'number' ? Number(v) : v;
    }
  }
  const error = invalidField(form, values);
  return error ? { error } : { values };
}
