import 'server-only';

import {
  isWorkAnchor,
  type OrchestratorStore,
  type ProviderFallbackAuthority,
  type ProviderFallbackRequest,
  type ReviewQueueHolds,
  type Run,
  type Task,
} from '@agent-lcars/orchestrator';
import {
  fallbackPipelinesSchema,
  PIPELINES,
  workPayloadSchema,
} from '@agent-lcars/work';

import { readAgentDispatchSetting } from './agent-dispatch';
import { isControlPlaneRepository } from './deployment';
import { readEffectiveReviewPolicy, reviewClaimPolicy } from './review-policy';
import { repoKey, supportedAgentPipelines } from './watched-repo';
import { getWatchedRepos } from './watched-repos-config';
import { repositoryForbiddenReason } from './work-authorization';
import {
  grantForPrincipal,
  jobAutomationPrincipalForGrants,
  type WorkGrant,
  workGrants,
} from './work-grants';

/** Synthetic principal recorded on signed GitHub webhook PR review admissions
 * so quota/cooldown fallback can re-verify repository admission and review-mode
 * scope without requiring an operator Work grant. */
export const GITHUB_PR_REVIEW_PRINCIPAL = 'svc:github-pr-review';

/** Synthetic principal recorded on trusted GitHub PR remediation and console PR
 * handoff admissions so quota/cooldown fallback can switch across coding
 * providers instead of stalling on a single provider's limit. */
export const GITHUB_PR_REMEDIATION_PRINCIPAL = 'svc:github-pr-remediation';

/** A trusted ingress supplies identity; callers supply only ordered choices. */
export function authorizeProviderFallback(
  principal: {
    principal: string;
    pipelines: readonly string[];
    sourceRepository?: string;
  },
  pipeline: string,
  alternatives: readonly string[] | undefined,
): ProviderFallbackRequest | undefined {
  if (alternatives === undefined) return undefined;
  const allowedPipelines = fallbackPipelinesSchema
    .parse(alternatives)
    .filter(
      (candidate) =>
        candidate !== pipeline && principal.pipelines.includes(candidate),
    );
  if (allowedPipelines.length === 0) return undefined;
  return {
    principal: principal.principal,
    allowedPipelines,
    ...(principal.sourceRepository === undefined
      ? {}
      : { sourceRepository: principal.sourceRepository }),
  };
}

export function authorizeGithubReviewProviderFallback(
  repository: string,
  pipeline: string,
  alternatives: readonly string[] | undefined,
): ProviderFallbackRequest | undefined {
  return authorizeProviderFallback(
    {
      principal: GITHUB_PR_REVIEW_PRINCIPAL,
      pipelines: PIPELINES,
      sourceRepository: repository,
    },
    pipeline,
    alternatives,
  );
}

export function authorizeGithubRemediationProviderFallback(
  repository: string,
  pipeline: string,
  alternatives: readonly string[] | undefined,
): ProviderFallbackRequest | undefined {
  return authorizeProviderFallback(
    {
      principal: GITHUB_PR_REMEDIATION_PRINCIPAL,
      pipelines: PIPELINES,
      sourceRepository: repository,
    },
    pipeline,
    alternatives,
  );
}

/** Re-resolve authority for each decision, including scope/repository removal.
 * The original policy is an upper bound, never a grant for a future attempt. */
export function currentFallbackPipelines(
  task: Task,
  run: Run,
  grants: WorkGrant[],
  repositoryAdmitted: (repository: string) => boolean,
): readonly string[] {
  const policy = run.providerFallback;
  if (policy === undefined) return [];
  const admitCurrent = (granted: readonly string[]) => {
    const alternatives = granted.filter((pipeline) =>
      policy.allowedPipelines.includes(pipeline),
    );
    const first = policy.attemptedPipelines?.[0];
    return alternatives.length > 0 &&
      first !== undefined &&
      granted.includes(first) &&
      !alternatives.includes(first)
      ? [first, ...alternatives]
      : alternatives;
  };
  const payload = workPayloadSchema.safeParse(task.work);
  if (!payload.success) return [];
  const repository = payload.data.spec.target.repo;
  if (
    repositoryForbiddenReason(policy, repository, repositoryAdmitted) !==
      undefined ||
    (!isWorkAnchor(task.task) && task.task.repo !== repository)
  )
    return [];
  if (policy.principal === GITHUB_PR_REVIEW_PRINCIPAL) {
    if (
      run.params?.['mode'] !== 'review' ||
      payload.data.origin.channel !== 'github' ||
      isWorkAnchor(task.task)
    )
      return [];
    return admitCurrent(PIPELINES);
  }
  if (policy.principal === GITHUB_PR_REMEDIATION_PRINCIPAL) {
    if (
      (run.params?.['mode'] !== 'implement' &&
        run.params?.['mode'] !== 'reply') ||
      isWorkAnchor(task.task)
    )
      return [];
    let allowedByRepo: readonly string[] = PIPELINES;
    try {
      const watchedRepo = getWatchedRepos().find(
        (repo) => repoKey(repo) === repository,
      );
      if (watchedRepo !== undefined) {
        if (watchedRepo.agents === false) return [];
        allowedByRepo = supportedAgentPipelines(watchedRepo);
      }
    } catch {
      // Isolated unit tests that omit AGENT_LCARS_WATCHED_REPOS rely on the
      // caller-injected `repositoryAdmitted` predicate above.
    }
    return admitCurrent(
      PIPELINES.filter((pipeline) => allowedByRepo.includes(pipeline)),
    );
  }
  const grant = grantForPrincipal(policy.principal, grants);
  const isJobAutomation =
    Boolean(run.params?.['jobOccurrence']) &&
    grant !== undefined &&
    grant.principal === jobAutomationPrincipalForGrants(grants);
  if (
    grant === undefined ||
    (run.params?.['jobOccurrence'] && !grant.pipelines.includes('goose')) ||
    (!grant.scopes.includes('work.operator') && !isJobAutomation)
  )
    return [];
  return admitCurrent(grant.pipelines);
}

/** The current code-review claim policy; undefined when it cannot be read. */
export async function readReviewClaimPolicy() {
  return reviewClaimPolicy(await readEffectiveReviewPolicy());
}

/** Deliberate review holds for the queue backlog projection (#4069, #4070).
 * An unreadable budget or policy leaves the backlog counting those reviews. */
export async function readReviewQueueHolds(
  store: Pick<OrchestratorStore, 'readReviewBudget'>,
  now: string,
): Promise<ReviewQueueHolds> {
  const [dispatch, reviewPolicy, budget] = await Promise.all([
    readAgentDispatchSetting(),
    readReviewClaimPolicy(),
    store.readReviewBudget?.(now),
  ]);
  return {
    ...(dispatch === undefined ? {} : { agentDispatch: dispatch }),
    ...(reviewPolicy === undefined ? {} : { reviewPolicy }),
    ...(budget?.window === undefined || budget.remaining === null
      ? {}
      : { reviewBudgetWindow: budget.window }),
  };
}

export const providerFallbackAuthority: ProviderFallbackAuthority = {
  pipelines: PIPELINES,
  allowedPipelines: (task, run) =>
    currentFallbackPipelines(task, run, workGrants(), isControlPlaneRepository),
  reviewClaimPolicy: readReviewClaimPolicy,
  agentDispatch: readAgentDispatchSetting,
};
