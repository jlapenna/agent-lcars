import { z } from 'zod';

import { formSchema, valuesSchema } from './question-form';
import {
  presentSurfaceSchema,
  screenQuestionSchema,
  storedFormSchema,
  storedPresentationSchema,
} from './question-screen';
import { PIPELINES } from './spec';

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
const label = z.string().trim().min(1).max(70);
/** The task that asked: a Work ID, or `owner/repo#number`. */
const id = z
  .string()
  .max(160)
  .regex(/^(?:[0-9A-HJKMNP-TV-Z]{26}|[\w.-]+\/[\w.-]+#[1-9]\d{0,15})$/u);
const runId = z
  .string()
  .max(180)
  .regex(
    /^(?:work:[0-9A-HJKMNP-TV-Z]{26}|[\w.-]+\/[\w.-]+#[1-9]\d{0,15})\/r[1-9]\d{0,15}$/u,
  );

type InteractionTask = { workId: string } | { repo: string; issue: number };
/** How a question names its task: a Work ID, or `owner/repo#number`. */
export function interactionId(task: InteractionTask): string {
  return 'workId' in task ? task.workId : `${task.repo}#${task.issue}`;
}
export function interactionTask(id: string): InteractionTask {
  const [repo = '', issue] = id.split('#');
  return issue === undefined ? { workId: id } : { repo, issue: Number(issue) };
}
export function runInteractionId(runId: string): string {
  return runId.replace(/\/r\d+$/u, '').replace(/^work:/u, '');
}
const answer = {
  runId,
  questionId: key,
  requestId: key,
  values: valuesSchema,
  /** The pressed button of a screen; absent for a plain form. */
  action: key.optional(),
};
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

const sayBodyFields = {
  requestId: key,
  text: z.string().trim().min(1).max(4000).optional(),
  surface: presentSurfaceSchema.optional(),
  blocks: updateBlocksSchema.optional(),
};
function validateSayBody(
  value: { text?: string; surface?: unknown; blocks?: unknown },
  ctx: z.RefinementCtx,
) {
  if (!value.text && !value.surface)
    ctx.addIssue({
      code: 'custom',
      message: 'Provide Markdown text or an A2UI surface.',
    });
  if (value.surface && value.blocks)
    ctx.addIssue({
      code: 'custom',
      path: ['blocks'],
      message: 'Use an A2UI surface without legacy blocks.',
    });
}
export const sayUpdateSchema = z
  .strictObject(sayBodyFields)
  .superRefine(validateSayBody);
export type SayUpdate = z.infer<typeof sayUpdateSchema>;

export const interactionSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('ask'),
    runId,
    form: z.union([formSchema, screenQuestionSchema]),
  }),
  z
    .strictObject({
      op: z.literal('say'),
      runId,
      ...sayBodyFields,
    })
    .superRefine(validateSayBody),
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
  form: storedFormSchema.optional(),
  answeredBy: z.string().optional(),
  values: valuesSchema.optional(),
  action: key.optional(),
  update: z.string().optional(),
  presentation: storedPresentationSchema.optional(),
  blocks: updateBlocksSchema.optional(),
  notes: z
    .array(z.strictObject({ actor: z.string(), text: z.string() }))
    .optional(),
  continuation: z.string().optional(),
});
export type InteractionView = z.infer<typeof interactionViewSchema>;
