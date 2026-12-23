import { serializedJsonBytes } from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

import { WORK_TITLE_MAX, workSpecSchema } from './spec';
import { workIdSchema } from './work-id';

const key = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u);
const step = z.strictObject({
  key,
  needs: z.array(key).max(23).default([]),
  when: z
    .enum(['success', 'merged', 'delivered', 'settled', 'failure'])
    .default('success'),
  spec: workSpecSchema.optional(),
  workId: workIdSchema.optional(),
  includeReports: z.literal(true).optional(),
  maxAttempts: z.int().min(1).max(3).default(3),
});

export const workflowPlanSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(WORK_TITLE_MAX),
    parallelism: z.int().min(1).max(8).default(2),
    timeoutMinutes: z.int().min(1).max(10080).default(1440),
    steps: z.array(step).min(1).max(24),
  })
  .superRefine((plan, ctx) => {
    function reject(message: string) {
      ctx.addIssue({ code: 'custom', message });
    }
    if (serializedJsonBytes(plan) > 131072) reject('Plan exceeds 128 KiB');
    const linked = new Set<string>();
    const seen = new Set<string>();
    for (const s of plan.steps) {
      if (seen.has(s.key)) reject('Repeated step ' + s.key);
      seen.add(s.key);
      if (Boolean(s.spec) === Boolean(s.workId))
        reject('Supply either spec or workId for ' + s.key);
      if (!s.needs.length && s.when !== 'success')
        reject('A condition needs predecessors');
      if (s.workId) {
        if (s.needs.length || linked.has(s.workId) || s.maxAttempts !== 3)
          reject('Linked items must be unique roots without retry overrides');
        linked.add(s.workId);
      }
      if (
        s.includeReports &&
        (!s.spec ||
          !s.needs.length ||
          s.needs.some(
            (k) =>
              plan.steps.find((p) => p.key === k)?.spec?.target.repo !==
              s.spec?.target.repo,
          ))
      )
        reject('Reports require created dependencies in the same repository');
      if (
        s.when === 'delivered' &&
        s.includeReports &&
        s.needs.every(
          (k) =>
            plan.steps.find((p) => p.key === k)?.spec?.deliverable === 'report',
        )
      )
        reject('Delivery requires an implementation prerequisite');
      if (new Set(s.needs).size !== s.needs.length)
        reject('Repeated prerequisite for ' + s.key);
    }
    const resolved = new Set<string>();
    for (let i = 0; i < plan.steps.length; i++) {
      const next = plan.steps.find(
        (s) => !resolved.has(s.key) && s.needs.every((k) => resolved.has(k)),
      );
      if (!next) {
        reject('Unknown or cyclic dependency');
        break;
      }
      resolved.add(next.key);
    }
  });

export const workflowStepResultSchema = z.strictObject({
  key,
  state: z.enum([
    'waiting',
    'running',
    'parked',
    'done',
    'failed',
    'canceled',
    'skipped',
    'blocked',
  ]),
  workId: workIdSchema.optional(),
  runId: z.string().optional(),
  mergeCommit: z.string().optional(),
  noOp: z.literal(true).optional(),
  report: z.string().max(4000).optional(),
  pullRequest: z
    .strictObject({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
      number: z.int().positive(),
    })
    .optional(),
  reason: z.string().optional(),
  attempts: z.number().optional(),
});
export const workflowViewSchema = z.strictObject({
  id: workIdSchema,
  plan: workflowPlanSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  deadline: z.iso.datetime(),
  state: z.enum([
    'running',
    'waiting',
    'blocked',
    'canceling',
    'expiring',
    'done',
    'failed',
    'canceled',
    'expired',
  ]),
  reason: z.string().optional(),
  steps: z.array(workflowStepResultSchema),
});
export type WorkflowView = z.output<typeof workflowViewSchema>;
export type WorkflowPlan = z.output<typeof workflowPlanSchema>;
export type WorkflowResult = z.output<typeof workflowStepResultSchema>;
