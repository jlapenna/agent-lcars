import {
  type FormValues,
  type InteractionView,
  invalidField,
  offersAction,
  type UpdateBlock,
  type WorkForm,
} from '@agent-lcars/work';
import { z } from 'zod';

const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
const section = (text: string) => ({ type: 'section', text: plain(text) });

function workLink(id: string, url: string, label: string) {
  return {
    type: 'mrkdwn',
    text: '<' + url + '/work/' + id + '|' + label + '>',
    verbatim: true,
  };
}

export function closedQuestion(prompt: string, answered: boolean) {
  const label = answered ? 'Answered' : 'Question closed';
  return {
    text: 'LCARS · ' + label,
    blocks: [section(prompt), { type: 'context', elements: [plain(label)] }],
  };
}

function contentBlock(block: UpdateBlock) {
  switch (block.kind) {
    case 'summary':
      return section(block.title + '\n' + block.text);
    case 'checklist':
      return section(
        [
          block.title,
          ...block.items.map((i) => (i.done ? '☑ ' : '☐ ') + i.text),
        ].join('\n'),
      );
    case 'comparison':
      return section(
        [
          block.title,
          ...block.rows.map((r) => r.label + ' — ' + r.detail),
        ].join('\n'),
      );
    case 'screenshot':
    case 'deliverable': {
      const screenshot = block.kind === 'screenshot';
      return {
        type: 'context',
        elements: [
          plain(
            block.title + ' — ' + (screenshot ? block.alt : block.description),
          ),
          {
            type: 'mrkdwn',
            verbatim: true,
            text:
              '<' +
              block.url.replaceAll('&', '&amp;') +
              '|' +
              (screenshot ? 'View screenshot' : 'View deliverable') +
              '>',
          },
        ],
      };
    }
  }
}

export function slackCard(view: InteractionView, url: string) {
  const { form, id, runId, state, update } = view;
  if (form && view.answeredBy) return closedQuestion(form.prompt, true);
  if (!form && !update && state === 'running') {
    return {
      text: 'Work started',
      blocks: [
        {
          type: 'section',
          text: workLink(id, url, 'Open in LCARS'),
          accessory: {
            type: 'button',
            text: plain('Status'),
            action_id: 'lcars_status',
            value: id,
          },
        },
      ],
    };
  }
  const blocks: object[] = [];
  if (update)
    blocks.push(section(update), ...(view.blocks ?? []).map(contentBlock));
  if (form) {
    blocks.push({
      ...section(form.prompt),
      accessory: {
        type: 'button',
        text: plain('Answer'),
        action_id: 'lcars_answer',
        style: 'primary',
        value: JSON.stringify([runId, form.requestId]),
      },
    });
    if (form.screen)
      blocks.push({
        type: 'context',
        elements: [workLink(id, url, 'See the full question in LCARS')],
      });
    return { text: 'LCARS · Question', blocks };
  }
  if (state === 'running') return { text: 'LCARS · Update', blocks };
  const text = 'LCARS · ' + state;
  blocks.push(
    update ? { type: 'context', elements: [plain(text)] } : section(text),
  );
  return { text, blocks };
}

export function slackNotice(
  view: InteractionView,
  url: string,
  stale: boolean,
) {
  return {
    type: 'modal',
    title: plain(stale ? 'Question closed' : 'LCARS Work'),
    close: plain('Close'),
    blocks: [
      ...(stale
        ? [
            section(
              'This question is no longer open. Check the thread for a newer question.',
            ),
          ]
        : []),
      {
        type: 'section',
        text: workLink(view.id, url, 'View work · ' + view.state),
      },
    ],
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

// Block Kit has one submit button with a fixed label, so a screen's buttons
// become a choice. One button is still listed: the person must see what
// submitting says.
// The leading underscore keeps it apart from every field ID.
const ACTION_BLOCK = '_action';

function actionInput({ actions }: WorkForm) {
  if (!actions) return [];
  return [
    {
      type: 'input',
      block_id: ACTION_BLOCK,
      label: plain('Your answer'),
      optional: false,
      element: {
        action_id: 'value',
        type: 'static_select',
        options: actions.map((action, i) => ({
          text: plain(action.label),
          value: String(i),
        })),
      },
    },
  ];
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
        // A screen's required fields bind only its primary button.
        optional: !f.required || !!form.actions,
        element: { action_id: 'value', ...control(f) },
      })),
      ...actionInput(form),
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
  const first = form.fields[0]?.id ?? ACTION_BLOCK;
  if (
    !data.success ||
    Object.keys(data.data).some(
      (k) => k !== ACTION_BLOCK && !form.fields.some((f) => f.id === k),
    )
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
  const chosen = data.data[ACTION_BLOCK]?.value.selected_option?.value;
  const action = form.actions?.[Number(chosen ?? NaN)]?.name;
  if (!offersAction(form, action)) return { error: ACTION_BLOCK };
  const error = invalidField(form, values, action);
  return error ? { error } : { values, action };
}
