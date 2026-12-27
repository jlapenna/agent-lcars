import 'server-only';

import {
  isLive,
  type Run,
  runRecoveryDeadline,
} from '@agent-lcars/orchestrator';

import type { RepositoryJobs } from './repository-jobs';
import { runTokenMatches } from './run-token';

/** Names the run whose token the bearer is. Only an administrative job sends
 * it; the run routes carry the run ID in their path. */
export const RUN_ID_HEADER = 'x-lcars-run-id';

export interface JobRunAuthDeps {
  readRun: (runId: string) => Promise<Run | undefined>;
  jobs: () => {
    deps: { store: Pick<RepositoryJobs['deps']['store'], 'readOccurrence'> };
    authorizeOccurrence: RepositoryJobs['authorizeOccurrence'];
  };
  now: () => Date;
}

/** The Work-grant subject of a live repository-job run
 * (docs/repository-jobs.md, "Administrative jobs"). The profile is authorized
 * again on every call. Every refusal is the same `undefined`; a failed read
 * throws, so an outage is not reported as a refusal. */
export async function jobRunSubject(
  token: string,
  runId: string,
  deps: JobRunAuthDeps,
): Promise<string | undefined> {
  // The store cannot read an empty ID, and no run has one.
  if (runId === '') return undefined;
  const run = await deps.readRun(runId);
  if (
    run?.queue?.tokenHash === undefined ||
    !runTokenMatches(token, run.queue.tokenHash) ||
    !isLive(run.state) ||
    Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) <=
      deps.now().getTime()
  )
    return undefined;
  const id = run.params?.['jobOccurrence'];
  if (!id || !('workId' in run.task)) return undefined;
  const jobs = deps.jobs();
  const occurrence = await jobs.deps.store.readOccurrence(id);
  if (occurrence?.workId !== run.task.workId) return undefined;
  try {
    return `job-profile:${jobs.authorizeOccurrence(occurrence).name}`;
  } catch {
    return undefined;
  }
}
