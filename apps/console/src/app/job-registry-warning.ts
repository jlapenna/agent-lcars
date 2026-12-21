import 'server-only';

import { logger } from '@agent-lcars/logging';

import { repositoryJobs } from '../lib/repository-jobs-runtime';
import { context as workContext } from './work/context';

export const JOB_REGISTRY_UNAVAILABLE =
  'Job registry unavailable (repository jobs read failed).';

/** Bridge's Jobs summary (`bridgeDestinationReadouts`'s `jobs`). */
export type BridgeJobs =
  | 'unauthorized'
  | { registered: number; enabled: number; sourceIssues: number };

/**
 * The Bridge's job-registry read: its Jobs summary, and a data warning when
 * the registry cannot be read so an outage stays visible from the Bridge.
 * Only a login that could open Jobs (`work.operator` with the `goose`
 * pipeline) reads it, with the same single list read that page makes.
 * `jobs` is undefined when the read failed.
 */
export async function bridgeJobRegistry(): Promise<{
  warning?: string;
  jobs?: BridgeJobs;
}> {
  let work: Awaited<ReturnType<typeof workContext>>;
  try {
    work = await workContext();
  } catch (error) {
    // No principal, so no read: Bridge's Work panels report this failure.
    logger.error('agent-lcars: Bridge job registry context failed:', error);
    return {};
  }
  const { principal, runtime } = work;
  if (
    !principal?.scopes.has('work.operator') ||
    !principal.pipelines.includes('goose')
  ) {
    return { jobs: 'unauthorized' };
  }
  try {
    const catalog = await repositoryJobs(runtime).listFor(principal);
    return {
      jobs: {
        registered: catalog.length,
        enabled: catalog.filter((job) => job.enabled).length,
        sourceIssues: catalog.filter((job) => job.error).length,
      },
    };
  } catch (error) {
    logger.error('agent-lcars: Bridge job registry read failed:', error);
    return { warning: JOB_REGISTRY_UNAVAILABLE };
  }
}
