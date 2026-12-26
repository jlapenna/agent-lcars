import {
  type FormValues,
  type InteractionView,
  invalidField,
  type UpdateBlock,
  type WorkForm,
} from '@agent-lcars/work';
import { z } from 'zod';

const ANSWER = 'lcars_answer';
const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
const section = (text: string) => ({ type: 'section', text: plain(text) });

export function workLink(id: string, url: string, label: string) {
  return {
    type: 'mrkdwn',
    text: '<' + url + '/work/' + id + '|' + label + '>',
    verbatim: true,
  };
}

export function closedQuestion(prompt: string, answered: boolean) {
  const label = answered ? 'Answered' : 'Question closed';
  const next = answered
    ? '. The agent has your reply and will post here when it finishes or needs you.'
    : '';
  return {
    text: 'LCARS · ' + label,
    blocks: [
      section(prompt),
      { type: 'context', elements: [plain(label + next)] },
    ],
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

// Slack caps a section at 3,000 characters and refuses a message whose blocks
// are too long in total, which would lose the question.
const SECTION_LIMIT = 3_000;
const CONTENT_LIMIT = 9_000;

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** What an agent's screen says around its inputs and buttons, in order. Each
 * component is one block, plus one for each 3,000 characters it runs over, so
 * a 40-component screen stays under Slack's 50 blocks a message. */
function screenContent(form: WorkForm): object[] {
  const byId = new Map(form.screen?.components.map((c) => [c.id, c]));
  const blocks: object[] = [];
  let left = CONTENT_LIMIT;
  const say = (text: string) => {
    const shown = text.slice(0, Math.max(left, 0));
    left -= text.length;
    for (let at = 0; at < shown.length; at += SECTION_LIMIT)
      blocks.push(section(shown.slice(at, at + SECTION_LIMIT)));
  };
  const draw = (id: string) => {
    const component = byId.get(id);
    switch (component?.component) {
      case 'Column':
      case 'Row':
        component.children.forEach(draw);
        break;
      case 'Text':
      case 'Code':
        say(component.text);
        break;
      case 'Comparison':
        say(
          component.rows
            .map((row) => row.label + '\n' + row.detail)
            .join('\n\n'),
        );
        break;
      case 'Link': {
        const url = new URL(component.url);
        const href = url.href.replaceAll('|', '%7C');
        const text = component.text + ' (' + url.host + ')';
        left -= href.length + text.length;
        if (left < 0) break;
        blocks.push({
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: '<' + escaped(href) + '|' + escaped(text) + '>',
              verbatim: true,
            },
          ],
        });
      }
    }
  };
  draw('root');
  if (left < 0)
    blocks.push({
      type: 'context',
      elements: [plain('This question continues in LCARS.')],
    });
  return blocks;
}

function questionBlocks(
  { id, runId }: InteractionView,
  form: WorkForm,
  url: string,
): object[] {
  // Slack wants distinct action IDs within a block.
  const buttons = form.actions?.map(({ name, label, primary }) => ({
    label,
    primary,
    action_id: ANSWER + ':' + name,
    value: [runId, form.requestId, name],
  })) ?? [
    {
      label: 'Send answer',
      primary: true,
      action_id: ANSWER,
      value: [runId, form.requestId],
    },
  ];
  return [
    section(form.prompt),
    ...screenContent(form),
    ...form.fields.map((f) => input(f, form.screen?.initial[f.id], 'message')),
    {
      type: 'actions',
      elements: buttons.map(({ label, primary, action_id, value }) => ({
        type: 'button',
        text: plain(label),
        action_id,
        ...(primary ? { style: 'primary' } : {}),
        value: JSON.stringify(value),
      })),
    },
    ...(form.screen
      ? [
          {
            type: 'context',
            elements: [workLink(id, url, 'See the full question in LCARS')],
          },
        ]
      : []),
  ];
}

export function slackCard(view: InteractionView, url: string) {
  const { form, state, update } = view;
  if (form && view.answeredBy) return closedQuestion(form.prompt, true);
  const blocks: object[] = [];
  if (update)
    blocks.push(section(update), ...(view.blocks ?? []).map(contentBlock));
  if (form) {
    blocks.push(...questionBlocks(view, form, url));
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

type Field = WorkForm['fields'][number];

function control(
  f: Field,
  value: FormValues[string] | undefined,
  surface: 'message' | 'modal',
) {
  const options = (f.options ?? ['Yes', 'No']).map((label, i) => ({
    text: plain(label),
    value: String(i),
  }));
  const chosen = (f.options ?? [true, false]).flatMap((option, i) =>
    (Array.isArray(value) ? value.includes(String(option)) : option === value)
      ? options.slice(i, i + 1)
      : [],
  );
  const typed = value === undefined ? {} : { initial_value: String(value) };
  switch (f.kind) {
    case 'choice':
    case 'boolean':
      return {
        type: 'static_select',
        options,
        ...(chosen.length ? { initial_option: chosen[0] } : {}),
      };
    case 'multiple':
      return {
        type: 'checkboxes',
        options,
        ...(chosen.length ? { initial_options: chosen } : {}),
      };
    case 'date':
      return {
        type: 'datepicker',
        ...(value === undefined ? {} : { initial_date: value }),
      };
    case 'number':
      // Slack allows number inputs only in modals.
      return surface === 'modal'
        ? { type: 'number_input', is_decimal_allowed: true, ...typed }
        : { type: 'plain_text_input', ...typed };
    case 'text':
      return {
        type: 'plain_text_input',
        multiline: true,
        max_length: 500,
        ...typed,
      };
  }
}

function input(
  f: Field,
  value: FormValues[string] | undefined,
  surface: 'message' | 'modal',
) {
  return {
    type: 'input',
    block_id: f.id,
    label: plain(f.label),
    optional: !f.required,
    element: { action_id: 'value', ...control(f, value, surface) },
  };
}

/** The dialog for a press that could not be sent as it was. */
export function slackModal(
  form: WorkForm,
  metadata: string,
  action?: string,
  raw: unknown = {},
) {
  // Suggest a value only for an input the message did not have, so one the
  // person cleared stays cleared.
  const sent = fields.safeParse(raw).data ?? {};
  const { values } = slackValues(form, raw, action);
  const pressed = form.actions?.find(({ name }) => name === action);
  // A required input belongs to the primary button, so any other button leaves
  // it out rather than calling it optional.
  const shown =
    pressed && !pressed.primary
      ? form.fields.filter((f) => !f.required)
      : form.fields;
  // Slack's limit for a submit label.
  const fits = !pressed || pressed.label.length <= 24;
  return {
    type: 'modal',
    callback_id: ANSWER,
    private_metadata: metadata,
    title: plain('Not sent yet'),
    submit: plain(pressed && fits ? pressed.label : 'Send answer'),
    close: plain('Cancel'),
    blocks: [
      section(form.prompt),
      ...screenContent(form),
      ...shown.map((f) =>
        input(
          f,
          f.id in sent ? values[f.id] : form.screen?.initial[f.id],
          'modal',
        ),
      ),
      ...(fits ? [] : [section('Your answer: ' + pressed.label)]),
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

/** Whether Slack sent every input, empty ones included. A message posted
 * without inputs has none, and its press must still ask for them. */
export function hasInputs(form: WorkForm, raw: unknown) {
  const data = fields.safeParse(raw);
  return form.fields.every((f) => data.success && f.id in data.data);
}

/** The answer so far, with the first input that stops it from being sent. */
export function slackValues(
  form: WorkForm,
  raw: unknown,
  action?: string,
): { values: FormValues; error?: string } {
  const data = fields.safeParse(raw);
  const values: FormValues = {};
  let error: string | undefined;
  if (
    !data.success ||
    Object.keys(data.data).some((k) => !form.fields.some((f) => f.id === k))
  )
    return { values, error: form.fields[0]?.id ?? '' };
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
      const value =
        f.kind === 'boolean'
          ? { 0: true, 1: false }[index]
          : f.options?.[Number(index)];
      if (value === undefined) error ??= f.id;
      else values[f.id] = value;
    } else {
      const v = f.kind === 'date' ? field.selected_date : field.value;
      if (!v) continue;
      const value = f.kind === 'number' ? Number(v) : v;
      if (!v.trim() || v.length > 500 || Number.isNaN(value)) error ??= f.id;
      else values[f.id] = value;
    }
  }
  error ??= invalidField(form, values, action);
  return { values, ...(error === undefined ? {} : { error }) };
}
