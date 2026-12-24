import { interactionSchema } from '@agent-lcars/work';
import { z } from 'zod';
export const controlMeta = z.strictObject({
  channel: z.string(),
  root: z.string(),
  user: z.string(),
  runId: z.string(),
  state: z.string(),
  question: z.string().nullable(),
  answered: z.boolean(),
});
export const operation = z.enum(['retry', 'continue', 'cancel']);
export const slackControlSchema = z.strictObject({
  op: z.literal('slack-control'),
  address: interactionSchema
    .refine((v) => v.op === 'slack-view')
    .transform((v) => {
      if (v.op !== 'slack-view') return z.NEVER;
      return v;
    }),
  expected: controlMeta,
  action: operation,
  requestId: z.string().length(64),
  text: z.string().trim().max(3000).optional(),
});
export type SlackControl = z.infer<typeof slackControlSchema>;
