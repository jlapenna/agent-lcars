import { z } from 'zod';

import {
  actionSchema,
  fieldSchema,
  type FormValues,
  invalidValue,
  type QuestionAction,
  valuesSchema,
  type WorkField,
} from './question-form';

/** The A2UI catalogs LCARS renders. See docs/work-interactions.md. */
export const QUESTION_CATALOG_ID = 'lcars.jlapenna.net:question/v1';
export const PRESENT_CATALOG_ID = 'lcars.jlapenna.net:present/v1';
export const QUESTION_SCREEN_MAX_BYTES = 16_384;

const componentId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
const label = z.string().trim().min(1).max(70);
/** A top-level path is the answer's key, so it follows a form field's rules. */
const binding = z.strictObject({
  '@path': z.string().regex(/^\/[a-z][a-zA-Z0-9_]{0,39}$/u),
});
const checks = z
  .tuple([
    z.strictObject({
      condition: z.strictObject({
        '@call': z.literal('required'),
        args: z.strictObject({ value: binding }),
      }),
      message: z.string().trim().min(1).max(200).optional(),
    }),
  ])
  .optional();
const input = { id: componentId, label, value: binding, '@checks': checks };
const children = z.array(componentId).min(1).max(20);
const httpsLink = z
  .string()
  .max(1000)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !/[<>|\s]/u.test(value)
    );
  }, 'Provide an HTTPS link without credentials.');

export const displayComponentSchema = z.discriminatedUnion('component', [
  z.strictObject({ id: componentId, component: z.literal('Column'), children }),
  z.strictObject({ id: componentId, component: z.literal('Row'), children }),
  z.strictObject({
    id: componentId,
    component: z.literal('Text'),
    text: z.string().trim().min(1).max(2_000),
  }),
  z.strictObject({
    id: componentId,
    component: z.literal('Code'),
    text: z.string().min(1).max(4_000),
  }),
  z.strictObject({
    id: componentId,
    component: z.literal('Comparison'),
    rows: z
      .array(
        z.strictObject({ label, detail: z.string().trim().min(1).max(500) }),
      )
      .min(2)
      .max(8),
  }),
  z.strictObject({
    id: componentId,
    component: z.literal('Checklist'),
    items: z
      .array(
        z.strictObject({
          text: z.string().trim().min(1).max(200),
          done: z.boolean(),
        }),
      )
      .min(1)
      .max(8),
  }),
  z.strictObject({
    id: componentId,
    component: z.literal('Link'),
    text: label,
    url: httpsLink,
  }),
]);
export type DisplayComponent = z.infer<typeof displayComponentSchema>;

export const screenComponentSchema = z.discriminatedUnion('component', [
  ...displayComponentSchema.options,
  z.strictObject({
    ...input,
    component: z.literal('TextField'),
    variant: z.enum(['shortText', 'longText', 'number']).optional(),
  }),
  z.strictObject({
    ...input,
    component: z.literal('DateTimeInput'),
    enableDate: z.literal(true),
    enableTime: z.literal(false).optional(),
  }),
  z.strictObject({
    ...input,
    component: z.literal('ChoicePicker'),
    variant: z.enum(['mutuallyExclusive', 'multipleSelection']).optional(),
    options: z
      .array(
        z
          .strictObject({ label, value: label })
          .refine(
            (option) => option.label === option.value,
            "An option's value must equal its label.",
          ),
      )
      .min(2)
      .max(10)
      .refine(
        (options) =>
          new Set(options.map((option) => option.value)).size ===
          options.length,
        'Options must be unique.',
      ),
  }),
  z.strictObject({ ...input, component: z.literal('CheckBox') }),
  z.strictObject({
    id: componentId,
    component: z.literal('Button'),
    child: componentId,
    variant: z.enum(['default', 'primary']).optional(),
    action: z.strictObject({ event: z.strictObject({ name: componentId }) }),
  }),
]);
export type ScreenComponent = z.infer<typeof screenComponentSchema>;
type ScreenInput = Extract<ScreenComponent, { value: unknown }>;

const surfaceSchema = z.strictObject({
  version: z.literal('1.0'),
  createSurface: z.strictObject({
    surfaceId: componentId,
    catalogId: z.literal(QUESTION_CATALOG_ID),
    dataModel: z
      .record(
        z.string(),
        z.union([
          z.string().max(500),
          z.number(),
          z.boolean(),
          z.array(label).max(10),
        ]),
      )
      .optional(),
    components: z.array(screenComponentSchema).min(1).max(40),
  }),
});
type Surface = z.infer<typeof surfaceSchema>['createSurface'];

export const screenPath = (component: ScreenInput) =>
  component.value['@path'].slice(1);

function screenField(component: ScreenInput): WorkField {
  const common = {
    id: screenPath(component),
    label: component.label,
    required: component['@checks'] !== undefined,
  };
  switch (component.component) {
    case 'TextField':
      return {
        ...common,
        kind: component.variant === 'number' ? 'number' : 'text',
      };
    case 'DateTimeInput':
      return { ...common, kind: 'date' };
    case 'CheckBox':
      return { ...common, kind: 'boolean' };
    case 'ChoicePicker':
      return {
        ...common,
        kind: component.variant === 'multipleSelection' ? 'multiple' : 'choice',
        options: component.options.map((option) => option.value),
      };
  }
}

function compile({ components, dataModel }: Surface): {
  fields: WorkField[];
  actions: QuestionAction[];
  initial: FormValues;
} {
  const byId = new Map(components.map((c) => [c.id, c]));
  if (byId.size !== components.length)
    throw new Error('Component IDs must be unique.');
  const fields: WorkField[] = [];
  const actions: QuestionAction[] = [];
  const seen = new Set<string>();
  // Walk from the root so fields and buttons keep their reading order.
  const visit = (id: string) => {
    const component = byId.get(id);
    if (!component) throw new Error(`Component ${id} is not defined.`);
    if (seen.has(id)) throw new Error(`Component ${id} is used twice.`);
    seen.add(id);
    if ('children' in component) component.children.forEach(visit);
    else if (component.component === 'Button') {
      const text = byId.get(component.child);
      visit(component.child);
      const name = label.safeParse(
        text?.component === 'Text' ? text.text : undefined,
      );
      if (!name.success)
        throw new Error(`Button ${id} needs a Text label of 1-70 characters.`);
      actions.push({
        name: component.action.event.name,
        label: name.data,
        primary: component.variant === 'primary',
      });
    } else if ('value' in component) {
      const check = component['@checks']?.[0].condition.args.value['@path'];
      if (check !== undefined && check !== component.value['@path'])
        throw new Error(`Component ${id} must check its own value.`);
      fields.push(screenField(component));
    }
  };
  visit('root');
  if (seen.size !== components.length)
    throw new Error('Every component must be reachable from root.');
  const unique = (values: string[]) => new Set(values).size === values.length;
  if (!unique(fields.map((f) => f.id)))
    throw new Error('Each input must bind its own path.');
  if (
    !unique(actions.map((a) => a.name)) ||
    !unique(actions.map((a) => a.label))
  )
    throw new Error('Button names and labels must be unique.');
  if (fields.length > 8) throw new Error('Use at most eight inputs.');
  if (actions.length < 1 || actions.length > 4)
    throw new Error('Use one to four buttons.');
  if (!fields.length && actions.length < 2)
    throw new Error('A screen without inputs needs at least two buttons.');
  if (actions.filter((a) => a.primary).length > 1)
    throw new Error('Use at most one primary button.');
  const initial: FormValues = {};
  for (const [id, raw] of Object.entries(dataModel ?? {})) {
    const field = fields.find((f) => f.id === id);
    if (!field) throw new Error(`No input binds /${id}.`);
    // A2UI holds a single choice as a one-item list.
    const value =
      field.kind === 'choice' && Array.isArray(raw) && raw.length < 2
        ? raw[0]
        : raw;
    if (value === undefined || value === '') continue;
    if (Array.isArray(value) && !value.length) continue;
    if (invalidValue(field, value))
      throw new Error(`The initial value of /${id} does not fit its input.`);
    initial[id] = value;
  }
  return { fields, actions, initial };
}

export const screenQuestionSchema = z
  .strictObject({
    requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
    prompt: z.string().trim().min(1).max(500),
    surface: surfaceSchema,
  })
  .superRefine((question, ctx) => {
    if (
      new TextEncoder().encode(JSON.stringify(question.surface)).length >
      QUESTION_SCREEN_MAX_BYTES
    )
      ctx.addIssue({ code: 'custom', message: 'The screen exceeds 16 KiB.' });
    try {
      compile(question.surface.createSurface);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['surface'],
        message: error instanceof Error ? error.message : 'Invalid screen.',
      });
    }
  });
export type ScreenQuestion = z.infer<typeof screenQuestionSchema>;

/** A question as LCARS keeps and shows it: a plain form, or a screen compiled
 * into the same typed fields with its buttons and layout. */
export const storedFormSchema = z.strictObject({
  requestId: z.string(),
  prompt: z.string(),
  fields: z.array(fieldSchema).max(8),
  actions: z.array(actionSchema).max(4).optional(),
  screen: z
    .strictObject({
      components: z.array(screenComponentSchema),
      initial: valuesSchema,
    })
    .optional(),
});
export type WorkForm = z.infer<typeof storedFormSchema>;

/** Turns a validated screen into the typed form that owns its answer. */
export function compileScreen(question: ScreenQuestion): WorkForm {
  const { fields, actions, initial } = compile(question.surface.createSurface);
  return {
    requestId: question.requestId,
    prompt: question.prompt,
    fields,
    actions,
    screen: { components: question.surface.createSurface.components, initial },
  };
}

function validatePresentation(components: DisplayComponent[]) {
  const byId = new Map(components.map((c) => [c.id, c]));
  if (byId.size !== components.length)
    throw new Error('Component IDs must be unique.');
  const seen = new Set<string>();
  const visit = (id: string) => {
    const component = byId.get(id);
    if (!component) throw new Error(`Component ${id} is not defined.`);
    if (seen.has(id)) throw new Error(`Component ${id} is used twice.`);
    seen.add(id);
    if ('children' in component) component.children.forEach(visit);
  };
  visit('root');
  if (seen.size !== components.length)
    throw new Error('Every component must be reachable from root.');
}

export const presentSurfaceSchema = z
  .strictObject({
    version: z.literal('1.0'),
    createSurface: z.strictObject({
      surfaceId: componentId,
      catalogId: z.literal(PRESENT_CATALOG_ID),
      components: z.array(displayComponentSchema).min(1).max(40),
    }),
  })
  .superRefine((surface, ctx) => {
    if (
      new TextEncoder().encode(JSON.stringify(surface)).length >
      QUESTION_SCREEN_MAX_BYTES
    )
      ctx.addIssue({ code: 'custom', message: 'The surface exceeds 16 KiB.' });
    try {
      validatePresentation(surface.createSurface.components);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['createSurface'],
        message: error instanceof Error ? error.message : 'Invalid surface.',
      });
    }
  });
export type PresentSurface = z.infer<typeof presentSurfaceSchema>;

export const storedPresentationSchema = z.strictObject({
  components: z.array(displayComponentSchema).min(1).max(40),
});
export type WorkPresentation = z.infer<typeof storedPresentationSchema>;

export function compilePresentation(surface: PresentSurface): WorkPresentation {
  validatePresentation(surface.createSurface.components);
  return { components: surface.createSurface.components };
}

/** First readable line of a presentation surface, for status previews when
 * an update carries no separate Markdown summary. */
export function summarizePresentation({
  components,
}: WorkPresentation): string {
  const byId = new Map(components.map((c) => [c.id, c]));
  const find = (id: string): string | undefined => {
    const component = byId.get(id);
    if (!component) return undefined;
    switch (component.component) {
      case 'Column':
      case 'Row':
        for (const child of component.children) {
          const hit = find(child);
          if (hit) return hit;
        }
        return undefined;
      case 'Text':
        return component.text;
      case 'Checklist':
        return component.items[0]?.text;
      case 'Comparison':
        return component.rows[0]
          ? `${component.rows[0].label} — ${component.rows[0].detail}`
          : undefined;
      case 'Link':
        return `[${component.text}](${component.url})`;
      case 'Code':
        return component.text.trim() || undefined;
    }
  };
  return (find('root') ?? 'Posted an update.').slice(0, 500);
}
