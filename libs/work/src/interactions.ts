import { z } from 'zod';

import { PIPELINES } from './spec';

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
const label = z.string().trim().min(1).max(70);
const fieldSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/u),
    label,
    kind: z.enum(['text', 'number', 'date', 'boolean', 'choice', 'multiple']),
    options: z.array(label).min(2).max(10).optional(),
    required: z.boolean().default(false),
  })
  .refine(
    (f) =>
      f.kind === 'choice' || f.kind === 'multiple'
        ? f.options !== undefined &&
          new Set(f.options).size === f.options.length
        : f.options === undefined,
    'Provide unique options for choice and multiple only.',
  );
export const formSchema = z
  .strictObject({
    requestId: key,
    prompt: z.string().trim().min(1).max(500),
    fields: z.array(fieldSchema).min(1).max(8),
  })
  .refine(
    (f) => new Set(f.fields.map((field) => field.id)).size === f.fields.length,
    'Field IDs must be unique.',
  );
export type WorkForm = z.infer<typeof formSchema>;
const valueSchema = z.union([
  z.string().max(500),
  z.number(),
  z.boolean(),
  z.array(label).max(10),
]);
export const valuesSchema = z.record(key, valueSchema);
export type FormValues = z.infer<typeof valuesSchema>;

export function invalidField(
  form: WorkForm,
  values: FormValues,
): string | undefined {
  for (const id of Object.keys(values))
    if (!form.fields.some((f) => f.id === id)) return id;
  for (const f of form.fields) {
    const value = Object.hasOwn(values, f.id) ? values[f.id] : undefined;
    if (value === undefined) {
      if (f.required) return f.id;
      continue;
    }
    switch (f.kind) {
      case 'text':
        if (typeof value !== 'string' || !value.trim()) return f.id;
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) return f.id;
        break;
      case 'date':
        if (!z.iso.date().safeParse(value).success) return f.id;
        break;
      case 'boolean':
        if (typeof value !== 'boolean') return f.id;
        break;
      case 'choice':
        if (typeof value !== 'string' || !f.options?.includes(value))
          return f.id;
        break;
      case 'multiple':
        if (
          !Array.isArray(value) ||
          !value.length ||
          new Set(value).size !== value.length ||
          value.some((v) => !f.options?.includes(v))
        )
          return f.id;
        break;
    }
  }
  return undefined;
}

const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/u);
const runId = z
  .string()
  .regex(/^work:[0-9A-HJKMNP-TV-Z]{26}\/r[1-9]\d{0,15}$/u);
const answer = { runId, questionId: key, requestId: key, values: valuesSchema };
const slackAddress = {
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
  app: key,
  team: key,
  channel: key,
  root: z.string().regex(/^\d{1,16}\.\d{6}$/u),
};
export const slackPolicySchema = z
  .strictObject({
    app: key,
    team: key,
    reactions: z.boolean().optional(),
    discovery: z
      .strictObject({
        owner: key,
        pipeline: z.enum(PIPELINES),
        users: z.record(key, z.string().startsWith('user:')),
      })
      .optional(),
    routes: z
      .array(
        z.strictObject({
          channel: key,
          repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
          pipeline: z.enum(PIPELINES),
          users: z.record(key, z.string().startsWith('user:')),
        }),
      )
      .min(1),
  })
  .refine(
    ({ routes }) =>
      new Set(routes.map((r) => r.channel)).size === routes.length &&
      new Set(routes.map((r) => r.repo.toLowerCase())).size === routes.length,
    'Require one channel per repository.',
  );
const publicLink = z
  .string()
  .max(1000)
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    if (!url) return false;
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !/[<>|\s]/u.test(value)
    );
  }, 'Provide a safe HTTPS link.');
const line = z.string().trim().min(1).max(200);
export const updateBlocksSchema = z
  .array(
    z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('summary'),
        title: label,
        text: z.string().trim().min(1).max(900),
      }),
      z.strictObject({
        kind: z.literal('checklist'),
        title: label,
        items: z
          .array(z.strictObject({ text: line, done: z.boolean() }))
          .min(1)
          .max(8),
      }),
      z.strictObject({
        kind: z.literal('comparison'),
        title: label,
        rows: z
          .array(z.strictObject({ label, detail: line }))
          .min(2)
          .max(8),
      }),
      z.strictObject({
        kind: z.literal('screenshot'),
        title: label,
        url: publicLink,
        alt: line,
      }),
      z.strictObject({
        kind: z.literal('deliverable'),
        title: label,
        url: publicLink,
        description: line,
      }),
    ]),
  )
  .min(1)
  .max(6);
export type UpdateBlock = z.infer<typeof updateBlocksSchema>[number];

export const interactionSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('ask'), runId, form: formSchema }),
  z.strictObject({
    op: z.literal('say'),
    runId,
    requestId: key,
    text: z.string().trim().min(1).max(1500),
    blocks: updateBlocksSchema.optional(),
  }),
  z.strictObject({ op: z.literal('inbox'), runId, ack: key.optional() }),
  z.strictObject({ op: z.literal('read'), id }),
  z.strictObject({ op: z.literal('answer'), id, ...answer }),
  z.strictObject({
    op: z.literal('slack-root'),
    ...slackAddress,
    user: key,
    text: z.string().trim().min(1).max(12000),
  }),
  z.strictObject({
    op: z.literal('slack-reply'),
    ...slackAddress,
    user: key,
    requestId: key,
    text: z.string().trim().min(1).max(4000),
  }),
  z.strictObject({
    op: z.literal('slack-answer'),
    ...slackAddress,
    user: key,
    ...answer,
  }),
  z.strictObject({ op: z.literal('slack-view'), ...slackAddress }),
]);
export type Interaction = z.infer<typeof interactionSchema>;
export const interactionViewSchema = z.strictObject({
  id,
  runId: z.string(),
  state: z.string(),
  form: formSchema.optional(),
  answeredBy: z.string().optional(),
  values: valuesSchema.optional(),
  update: z.string().optional(),
  blocks: updateBlocksSchema.optional(),
  notes: z
    .array(z.strictObject({ actor: z.string(), text: z.string() }))
    .optional(),
  continuation: z.string().optional(),
});
export type InteractionView = z.infer<typeof interactionViewSchema>;
