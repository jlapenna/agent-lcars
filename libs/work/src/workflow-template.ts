import { z } from 'zod';

import { WORK_TITLE_MAX, workTargetSchema } from './spec';
import { type WorkflowPlan, workflowPlanSchema } from './workflow';

const guidance = z.string().trim().min(1).max(131072);
const fields = {
  title: z.string().trim().min(1).max(WORK_TITLE_MAX),
  checks: z
    .array(
      z.strictObject({
        key: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
        description: guidance,
      }),
    )
    .min(1)
    .max(10),
  verify: guidance,
  report: guidance,
};
export const auditTemplateSchema = z.strictObject({
  ...fields,
  template: z.literal('audit-v1'),
  consolidate: guidance,
});
const templateSchema = z.discriminatedUnion('template', [
  auditTemplateSchema.extend(workTargetSchema.shape),
  z.strictObject({
    ...fields,
    ...workTargetSchema.shape,
    template: z.literal('repairs-v1'),
  }),
]);

const brief =
  'Return a complete report within 4000 characters. Include concrete evidence. No secrets.';
const evidence =
  'Start with "Verified: N" for the count of improvements you measured. Cite before/after evidence for each. Use zero if unproven.';

/** Resolve all inputs before admission. A saved plan never needs the template again. */
export function expandWorkflow(input: unknown): WorkflowPlan {
  if (!input || typeof input !== 'object' || !('template' in input))
    return workflowPlanSchema.parse(input);
  const t = templateSchema.parse(input);
  const base = {
    target: { repo: t.repo },
    pipeline: 'codex',
    priority: 'background',
  };
  function read(title: string, description: string) {
    return {
      ...base,
      title,
      deliverable: 'report',
      description: 'Read-only. ' + description + '\n' + brief,
    };
  }
  const branches =
    t.template === 'audit-v1'
      ? [
          ...t.checks.map((c) => ({
            key: 'check-' + c.key,
            spec: read(
              'Audit ' + c.key,
              c.description +
                '\nStart with "Findings: N". Cite each verified finding.',
            ),
          })),
          {
            key: 'consolidate',
            needs: t.checks.map((c) => 'check-' + c.key),
            includeReports: true,
            spec: {
              ...base,
              title: 'Consolidate audit findings',
              description: t.consolidate,
            },
          },
          {
            key: 'verify',
            needs: ['consolidate', ...t.checks.map((c) => 'check-' + c.key)],
            includeReports: true,
            when: 'delivered',
            spec: read(
              'Verify audit outcome',
              t.verify +
                '\n' +
                evidence +
                '\nOriginal read-only scope:\n' +
                t.checks.map((c) => c.key + ': ' + c.description).join('\n'),
            ),
          },
        ]
      : t.checks.flatMap((c) => [
          {
            key: 'fix-' + c.key,
            spec: {
              ...base,
              title: 'Repair ' + c.key,
              description: c.description,
            },
          },
          {
            key: 'verify-' + c.key,
            needs: ['fix-' + c.key],
            when: 'merged',
            spec: read(
              'Verify ' + c.key,
              t.verify +
                '\n' +
                evidence +
                '\nOriginal repair brief for reference only, do not implement it:\n' +
                c.description,
            ),
          },
        ]);
  return workflowPlanSchema.parse({
    title: t.title,
    parallelism: 2,
    timeoutMinutes: 6 * 24 * 60,
    steps: [
      ...branches,
      {
        key: 'report',
        needs: branches.map((s) => s.key),
        when: 'settled',
        includeReports: true,
        spec: read('Report outcomes', t.report),
      },
    ],
  });
}
