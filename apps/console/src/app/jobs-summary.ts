import 'server-only';

import { logger } from '@agent-lcars/logging';

import { repositoryJobs } from '../lib/repository-jobs-runtime';
import { context as workContext } from './work/context';

export const JOB_REGISTRY_UNAVAILABLE =
  'Job registry unavailable (repository jobs read failed).';

/** The Bridge's Jobs summary: the count `/work/jobs` lists, and a warning
 * when the registry cannot be read. */
export interface JobsSummary {
  count?: number;
  detail: string;
  warning?: string;
}

/**
 * Reads the Bridge's Jobs summary. Only a login that could open Jobs
 * (`work.operator` with the `goose` pipeline) reads the registry, with the
 * same single list read that page makes.
 */
export async function jobsSummary(): Promise<JobsSummary> {
  let work: Awaited<ReturnType<typeof workContext>>;
  try {
    work = await workContext();
  } catch (error) {
    // No principal, so no read; the registry is as unreadable as when the
    // list read fails, and says so the same way.
    logger.error('agent-lcars: Bridge jobs summary unavailable:', error);
    return {
      detail: 'Job registry unavailable',
      warning: JOB_REGISTRY_UNAVAILABLE,
    };
  }
  const { principal, runtime } = work;
  if (
    !principal?.scopes.has('work.operator') ||
    !principal.pipelines.includes('goose')
  ) {
    return { detail: 'Goose operator grant required' };
  }
  try {
    const jobs = await repositoryJobs(runtime).listFor(principal);
    return {
      count: jobs.length,
      detail: `${jobs.filter((job) => job.enabled).length} enabled · all permitted repos`,
    };
  } catch (error) {
    logger.error('agent-lcars: Bridge job registry read failed:', error);
    return {
      detail: 'Job registry unavailable',
      warning: JOB_REGISTRY_UNAVAILABLE,
    };
  }
}
