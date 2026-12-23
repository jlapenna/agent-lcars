import type { JobDefinition } from './repository-job-definition';

// The recipe selects evidence, never a principal, pipeline, repo or Work spec.
export function auditScope({ repository, name, job }: JobDefinition) {
  if (
    name !== 'frontend-performance-quality' ||
    job.inputs['mode'] !== 'analyze-and-fix' ||
    job.result.contract !== 'json-v1'
  )
    return;
  const scope = job.inputs['scope'];
  if (repository === 'jlapenna/agent-lcars' && scope === 'console')
    return {
      apps: ['console'],
      areas: [
        'bridge',
        'inbox',
        'agents',
        'work',
        'sessions',
        'costs',
        'shuttlebay',
        'shared',
      ],
    };
  if (
    repository === 'supersprinklesracing/sprinkles' &&
    scope === 'members,onecake,primes'
  )
    return { apps: scope.split(','), areas: [...scope.split(','), 'shared'] };
  return;
}
