import type { WorkflowDocument } from '@agent-lcars/orchestrator';
import { expandWorkflow, ulid, workflowViewSchema } from '@agent-lcars/work';

import { frontendTemplate } from './frontend-remediation';
import { canScheduleAudit, pinnedAudit } from './repository-job-definition';
import type { CatalogJob, JobOccurrence } from './repository-job-store';

export function validInventory(revision: string, report: unknown) {
  return (
    typeof report === 'string' &&
    report.split(/\r?\n/u, 1)[0]?.trim() === 'Inspected HEAD: ' + revision
  );
}

export function scheduleFollowUp(
  job: CatalogJob,
  occurrence: JobOccurrence,
  jobs: {
    authorizeOccurrence(occurrence: JobOccurrence, pipeline?: string): unknown;
    deps: {
      automationPrincipal?: () => string | undefined;
      granted(principal: string, repo: string, pipeline: string): boolean;
      now(): Date;
    };
  },
  previous?: JobOccurrence,
  pipeline?: string,
): { workflow?: WorkflowDocument; withheld?: string } {
  const { definition, artifact } = occurrence;
  if (
    occurrence.trigger !== 'schedule' ||
    occurrence.skipped ||
    !artifact?.successful
  )
    return {};
  const { deps } = jobs;
  const now = deps.now();
  const template = definition.job.followUp;
  let plan;
  if (template) {
    const inventory = artifact.artifacts['report.md'];
    if (
      !canScheduleAudit(
        definition.repository,
        definition.name,
        definition.job,
      ) ||
      !validInventory(definition.revision, inventory)
    )
      return { withheld: 'Missing inventory for pinned revision' };
    const previousRevision =
      previous?.successful &&
      previous.id === occurrence.baselineOccurrence &&
      previous.comparison === occurrence.comparison &&
      previous.jobId === occurrence.jobId
        ? previous.definition.revision
        : undefined;
    plan = pinnedAudit(
      template,
      definition.repository,
      definition.revision,
      occurrence.workId,
      previousRevision,
    );
  } else {
    // Legacy scans can settle without a repair plan.
    try {
      const repairs = frontendTemplate(occurrence, now);
      if (!repairs) return {};
      plan = expandWorkflow(repairs);
    } catch {
      return { withheld: 'No validated repair plan in this scan' };
    }
  }
  const repo = definition.repository;
  const owner = deps.automationPrincipal?.();
  if (
    !job.enabled ||
    job.error ||
    job.vetoedBy ||
    job.definition?.digest !== definition.digest ||
    job.enabledBy !== occurrence.principal
  )
    return { withheld: 'Schedule disabled or definition changed' };
  if (
    !owner ||
    !deps.granted(owner, repo, 'codex') ||
    !deps.granted(occurrence.principal, repo, 'codex')
  )
    return { withheld: 'Scheduled repair authority unavailable' };
  try {
    jobs.authorizeOccurrence(occurrence, pipeline);
  } catch {
    return { withheld: 'Scheduled execution profile changed or was revoked' };
  }

  const id = ulid(now.getTime());
  const view = workflowViewSchema.parse({
    id,
    plan,
    state: 'running',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    deadline: new Date(
      now.getTime() + plan.timeoutMinutes * 60000,
    ).toISOString(),
    steps: plan.steps.map((step) => ({ key: step.key, state: 'waiting' })),
  });
  return {
    workflow: {
      id,
      owner,
      session: false,
      active: true,
      workIds: [],
      sourceJobWorkId: occurrence.workId,
      view,
    },
  };
}
