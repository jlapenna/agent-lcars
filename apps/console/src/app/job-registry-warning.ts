import 'server-only';

import { logger } from '@agent-lcars/logging';

import { repositoryJobs } from '../lib/repository-jobs-runtime';
import { context as workContext } from './work/context';

export const JOB_REGISTRY_UNAVAILABLE =
  'Job registry unavailable (repository jobs read failed).';

/**
 * The Bridge's one job-registry signal: a warning when the registry cannot
 * be read. The Jobs count and summary live on `/work/jobs` only
 * (docs/console-information-architecture.md, "Moving a list or a figure");
 * this keeps a registry outage visible from the Bridge. Only a login that
 * could open Jobs (`work.operator` with the `goose` pipeline) reads it, with
 * the same single list read that page makes.
 */
export async function jobRegistryWarning(): Promise<string | undefined> {
  try {
    const { principal, runtime } = await workContext();
    if (
      !principal?.scopes.has('work.operator') ||
      !principal.pipelines.includes('goose')
    ) {
      return undefined;
    }
    await repositoryJobs(runtime).listFor(principal);
    return undefined;
  } catch (error) {
    logger.error('agent-lcars: Bridge job registry read failed:', error);
    return JOB_REGISTRY_UNAVAILABLE;
  }
}
