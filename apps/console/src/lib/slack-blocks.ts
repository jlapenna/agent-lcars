import {
  type FormValues,
  type InteractionView,
  invalidField,
  type ScreenComponent,
  type UpdateBlock,
  type WorkForm,
} from '@agent-lcars/work';
import { z } from 'zod';

import {
  codeSections,
  createSlackBudget,
  escapeMrkdwn,
  formatSlackHref,
  markdownSections,
  markdownToMrkdwn,
  mrkdwnSectionsFromFormatted,
  SLACK_MAX_BLOCKS,
  type SlackBudget,
} from './slack-markdown';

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
      ...markdownSections(prompt),
      { type: 'context', elements: [plain(label + next)] },
    ],
  };
}

function contentBlock(block: UpdateBlock, budget: SlackBudget): object[] {
  const title = `*${escapeMrkdwn(block.title)}*`;
  switch (block.kind) {
    case 'summary':
      return mrkdwnSectionsFromFormatted(
        `${title}\n${markdownToMrkdwn(block.text)}`,
        budget,
      );
    case 'checklist':
      return mrkdwnSectionsFromFormatted(
        [
          title,
          ...block.items.map(
            (i) =>
              (i.done ? '☑ ' : '☐ ') +
              markdownToMrkdwn(i.text).replaceAll('\n', '\n  '),
          ),
        ].join('\n'),
        budget,
      );
    case 'comparison':
      return mrkdwnSectionsFromFormatted(
        [
          title,
          ...block.rows.map(
            (r) => `*${escapeMrkdwn(r.label)}* — ${markdownToMrkdwn(r.detail)}`,
          ),
        ].join('\n'),
        budget,
      );
    case 'screenshot':
    case 'deliverable': {
      const screenshot = block.kind === 'screenshot';
      const detail = markdownToMrkdwn(
        screenshot ? block.alt : block.description,
      );
      const label = screenshot ? 'View screenshot' : 'View deliverable';
      budget.left -= block.title.length + detail.length + block.url.length;
      if (budget.left < 0) {
        budget.truncated = true;
        return [];
      }
      return [
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              verbatim: true,
              text: `${title} — ${detail}`,
            },
            {
              type: 'mrkdwn',
              verbatim: true,
              text: `<${block.url.replaceAll('&', '&amp;')}|${label}>`,
            },
          ],
        },
      ];
    }
  }
}

/** Renders A2UI display components in reading order within Slack's 9,000-char
 * and 50-block budgets. Shared by interactive question screens and presentation
 * surfaces. */
function displayBlocks(
  components: readonly ScreenComponent[] | undefined,
  overflowNotice: string,
  budget: SlackBudget = createSlackBudget(),
  maxBlocks = SLACK_MAX_BLOCKS - 2,
): object[] {
  if (!components?.length) return [];
  const byId = new Map(components.map((c) => [c.id, c]));
  const blocks: object[] = [];
  const pushBounded = (items: object[]) => {
    for (const item of items) {
      if (blocks.length >= maxBlocks) {
        budget.truncated = true;
        budget.left = -1;
        return;
      }
      blocks.push(item);
    }
  };
  const draw = (id: string) => {
    if (blocks.length >= maxBlocks) {
      budget.truncated = true;
      return;
    }
    const component = byId.get(id);
    switch (component?.component) {
      case 'Column':
      case 'Row':
        component.children.forEach(draw);
        break;
      case 'Text':
        pushBounded(markdownSections(component.text, budget));
        break;
      case 'Code':
        pushBounded(codeSections(component.text, budget));
        break;
      case 'Comparison':
        pushBounded(
          mrkdwnSectionsFromFormatted(
            component.rows
              .map(
                (row) =>
                  `*${escapeMrkdwn(row.label)}*\n${markdownToMrkdwn(row.detail)}`,
              )
              .join('\n\n'),
            budget,
          ),
        );
        break;
      case 'Checklist':
        pushBounded(
          mrkdwnSectionsFromFormatted(
            component.items
              .map(
                (item) =>
                  (item.done ? '☑ ' : '☐ ') +
                  markdownToMrkdwn(item.text).replaceAll('\n', '\n  '),
              )
              .join('\n'),
            budget,
          ),
        );
        break;
      case 'Link': {
        const url = new URL(component.url);
        const text = `${component.text} (${url.host})`;
        budget.left -= url.href.length + text.length;
        if (budget.left < 0 || blocks.length >= maxBlocks) {
          budget.truncated = true;
          break;
        }
        blocks.push({
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `<${formatSlackHref(url)}|${escapeMrkdwn(text)}>`,
              verbatim: true,
            },
          ],
        });
        break;
      }
    }
  };
  draw('root');
  if (budget.truncated || budget.left < 0)
    blocks.push({
      type: 'context',
      elements: [plain(overflowNotice)],
    });
  return blocks;
}

function questionBlocks(
  { id, runId }: InteractionView,
  form: WorkForm,
  url: string,
  existingBlocks = 0,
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
  const promptBlocks = markdownSections(form.prompt);
  const trailingCount = form.fields.length + 1 + (form.screen ? 1 : 0) + 1;
  const maxScreenBlocks = Math.max(
    0,
    SLACK_MAX_BLOCKS - existingBlocks - promptBlocks.length - trailingCount,
  );
  return [
    ...promptBlocks,
    ...displayBlocks(
      form.screen?.components,
      'This question continues in LCARS.',
      createSlackBudget(),
      maxScreenBlocks,
    ),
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

export function slackCard(
  view: InteractionView,
  url: string,
  options?: { overflow?: boolean; reportLink?: boolean },
) {
  const { form, state, update, presentation } = view;
  if (form && view.answeredBy) return closedQuestion(form.prompt, true);
  const blocks: object[] = [];
  const budget = createSlackBudget();
  const reservedForForm = form
    ? markdownSections(form.prompt).length +
      form.fields.length +
      1 +
      (form.screen ? 2 : 0)
    : 1;
  const maxUpdateBlocks = Math.max(1, SLACK_MAX_BLOCKS - reservedForForm - 1);
  if (update) {
    for (const item of markdownSections(update, budget)) {
      if (blocks.length >= maxUpdateBlocks) {
        budget.truncated = true;
        break;
      }
      blocks.push(item);
    }
  }
  if (presentation)
    blocks.push(
      ...displayBlocks(
        presentation.components,
        'This update continues in LCARS.',
        budget,
        Math.max(0, maxUpdateBlocks - blocks.length),
      ),
    );
  if (view.blocks) {
    for (const block of view.blocks) {
      for (const rendered of contentBlock(block, budget)) {
        if (blocks.length >= maxUpdateBlocks) {
          budget.truncated = true;
          break;
        }
        blocks.push(rendered);
      }
    }
  }
  if (!presentation && (budget.truncated || options?.overflow))
    blocks.push({
      type: 'context',
      elements: [workLink(view.id, url, 'This update continues in LCARS.')],
    });
  if (form) {
    blocks.push(...questionBlocks(view, form, url, blocks.length));
    return { text: 'LCARS · Question', blocks };
  }
  if (state === 'running') return { text: 'LCARS · Update', blocks };
  const text = 'LCARS · ' + state;
  const hasContent = Boolean(update || presentation || view.blocks?.length);
  const footerElements = [
    plain(text),
    ...(options?.reportLink
      ? [workLink(view.id, url, 'Read full report in LCARS')]
      : []),
  ];
  blocks.push(
    hasContent ? { type: 'context', elements: footerElements } : section(text),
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
      ...markdownSections(form.prompt),
      ...displayBlocks(
        form.screen?.components,
        'This question continues in LCARS.',
      ),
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
