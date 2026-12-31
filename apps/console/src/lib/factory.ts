import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const id = z.number().int().positive();
const repository = z.string().regex(/^[\w.-]+\/[\w.-]+$/u);
const merge = z.object({
  action: z.literal('closed'),
  repository: z.object({
    full_name: repository,
    default_branch: z.string().min(1),
  }),
  pull_request: z.object({
    merged: z.literal(true),
    merged_at: z.iso.datetime(),
    number: id,
    head: z.object({
      sha,
      ref: z.string(),
      repo: z.object({ full_name: repository }),
    }),
    base: z.object({ ref: z.string() }),
  }),
});

export function mergeEvent(payload: unknown) {
  const parsed = merge.safeParse(payload);
  if (!parsed.success) return;
  const { repository: base, pull_request: pr } = parsed.data;
  if (
    pr.head.repo.full_name !== base.full_name ||
    pr.base.ref !== base.default_branch ||
    pr.head.ref.startsWith('factory/')
  )
    return;
  return {
    repo: base.full_name,
    number: pr.number,
    head: pr.head.sha,
    at: new Date(pr.merged_at).toISOString(),
  };
}
const testResult = z
  .strictObject({
    index: id.max(12),
    status: z.enum(['passed', 'failed']),
    source: z.enum(['ci', 'isolated']),
    test: z.string().trim().min(1).max(200),
    checkId: id.optional(),
  })
  .refine((t) => (t.source === 'ci' ? Boolean(t.checkId) : !t.checkId));
const results = z.array(testResult).max(12);
const receipt = z.strictObject({ head: sha, review: id, tests: results });
/** Whether a message is a verification's report, in the one form LCARS reads,
 * that names no failed test. A report that names no test at all qualifies: it
 * found no defect. LCARS no longer starts verifications; this keeps their last
 * reports out of the Inbox until they age out of it. */
export function reportsNoFailure(message: string): boolean {
  try {
    const { tests } = receipt.parse(JSON.parse(message));
    return (
      new Set(tests.map((t) => t.index)).size === tests.length &&
      tests.every((t) => t.status === 'passed')
    );
  } catch {
    return false;
  }
}

export const diagnosis = z.strictObject({
  cause: z.enum(['infrastructure', 'provider', 'application', 'unknown']),
  recommendation: z.string().trim().min(1).max(300),
  transient: z.boolean(),
});

export function recoveryDecision(
  summary: string,
  cause: string,
  retries: (boolean | undefined)[],
  size: number,
) {
  if (
    !['provider-limit', 'provider-capacity'].includes(summary) ||
    cause !== 'provider' ||
    retries.includes(false)
  )
    return 'stopped';
  if (retries.includes(undefined)) return 'waiting';
  return retries.length === size ? 'recovered' : 'retry';
}

const base = {
  at: z.iso.datetime(),
  state: z.string(),
  due: z.number().optional(),
};
export const deliverySchema = z.object({
  ...base,
  kind: z.literal('delivery'),
  repo: repository,
  number: id,
  head: sha,
  fingerprint: z.string().optional(),
  review: id.optional(),
  first: z.boolean().optional(),
  interventions: z.number().optional(),
  passed: z.number().optional(),
  total: z.number().optional(),
  regression: z.string().optional(),
  regressionCoverage: z
    .strictObject({
      head: sha,
      review: id,
      checkedAt: z.iso.datetime(),
      findings: z.array(z.string()).min(1).max(64),
      checks: z.array(id).min(1).max(64),
      assertions: id.max(64),
    })
    .optional(),
});
export const groupSchema = z.object({
  ...base,
  kind: z.literal('group'),
  signature: z.string(),
  family: z.string(),
  summary: z.string(),
  members: z.array(z.string()),
  investigation: z.string().optional(),
  diagnosis: diagnosis.optional(),
  retries: z.array(z.object({ id: z.string(), workId: z.string() })),
  succeeded: z.number(),
});
export const factorySchema = z.discriminatedUnion('kind', [
  deliverySchema,
  groupSchema,
]);
export type Delivery = z.infer<typeof deliverySchema>;
export type FailureGroup = z.infer<typeof groupSchema>;
export type Outcome = Delivery | FailureGroup;
