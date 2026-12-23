import { expandWorkflow } from '@agent-lcars/work';

import { auditScope } from '@/lib/frontend-audit-scope';
import type { JobDefinition } from '@/lib/repository-job-definition';

import { DependencyGraph } from '../workflows/dependency-graph';
import styles from './jobs.module.css';

export function ScheduledWorkflow({
  definition,
}: {
  definition: JobDefinition;
}) {
  const { job, repository } = definition;
  if (!job.followUp && !auditScope(definition)) return null;

  // A scan supplies real areas only when it settles. Never infer findings from
  // a previous run or substitute them into a future schedule.
  const template = job.followUp ?? {
    template: 'repairs-v1',
    title: 'Example for one repair area',
    checks: [{ key: 'area', description: 'Repair a confirmed finding.' }],
    verify: 'Repeat the measurement after merge.',
    report: 'Summarize repairs and verification.',
  };
  const plan = expandWorkflow({ ...template, repo: repository });
  return (
    <details>
      <summary>Scheduled workflow</summary>
      <strong>{plan.title}</strong>
      <p className={styles.muted}>
        {job.followUp
          ? 'A successful scheduled inventory can start this audit. Verification follows a merge or an explicit no-op.'
          : 'Each confirmed area gets a repair, then a check after merge. A clean scan needs no repairs.'}{' '}
        Manual runs stop after the source job.
      </p>
      <DependencyGraph plan={plan} />
    </details>
  );
}
