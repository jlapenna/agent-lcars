'use server';

import { auth, githubAccessTokenFor, withFreshGithubAccessToken } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { deployRuns } from '@/lib/deploy-status';
import { controlPlaneRepository } from '@/lib/deployment';
import {
  createGithubUserClient,
  getGithubClient,
  getWatchedRepos,
} from '@/lib/github-client';
import { repoKey } from '@/lib/watched-repo';

const requireAdmin = createAdminAction(auth);

type Evidence = {
  state:
    | 'Verified'
    | 'Reported'
    | 'Workflow failed'
    | 'Failed'
    | 'In progress'
    | 'Inactive'
    | 'Unverified'
    | 'Unavailable';
  sha?: string;
  href?: string;
  at?: string;
};

type Target = { owner: string; repo: string };

async function automaticRuns(target: Target, sha: string) {
  const { actions } = getGithubClient().rest;
  // workflow_run uses the default branch tip for the downstream run's
  // head SHA. Locate the triggering push by SHA, then use its completion
  // time to bound the deployment lookup even for older merges.
  const ci = await actions.listWorkflowRuns({
    ...target,
    workflow_id: 'ci.yml',
    branch: 'main',
    event: 'push',
    head_sha: sha,
    per_page: 1,
  });
  const trigger = ci.data.workflow_runs[0];
  if (!trigger || trigger.head_sha !== sha || trigger.status !== 'completed')
    return [];
  const completed = Date.parse(trigger.updated_at);
  const windowStart = new Date(completed - 30 * 60_000)
    .toISOString()
    .replace('.000Z', 'Z');
  const windowEnd = new Date(completed + 30 * 60_000)
    .toISOString()
    .replace('.000Z', 'Z');
  const { data } = await actions.listWorkflowRuns({
    ...target,
    workflow_id: 'deploy-console.yml',
    branch: 'main',
    event: 'workflow_run',
    created: windowStart + '..' + windowEnd,
    per_page: 100,
  });
  return data.workflow_runs;
}

async function consoleEvidence(target: Target, sha: string): Promise<Evidence> {
  const { actions } = getGithubClient().rest;
  // A manual recovery can occur long after the source push, even after
  // its CI run has expired. Match the source marker across both triggers.
  const [automatic, manual, [observed]] = await Promise.all([
    automaticRuns(target, sha),
    actions.listWorkflowRuns({
      ...target,
      workflow_id: 'deploy-console.yml',
      branch: 'main',
      event: 'workflow_dispatch',
      per_page: 100,
    }),
    deployRuns([{ repo: target.owner + '/' + target.repo, mergeCommit: sha }]),
  ]);
  const candidates = [...automatic, ...manual.data.workflow_runs];
  const recorded = observed?.find(
    (entry) => entry.workflow === 'deploy-console.yml',
  );
  if (recorded && !candidates.some((run) => run.id === recorded.run)) {
    const { data } = await actions.getWorkflowRun({
      ...target,
      run_id: recorded.run,
    });
    candidates.push(data);
  }
  // The gate can finish green without deploying this commit. Only the
  // serving probe on the matching deployment is verification.
  const run = candidates
    .filter(
      (candidate) =>
        candidate.path === '.github/workflows/deploy-console.yml' &&
        candidate.display_title === 'Deploy console [source:' + sha + ']' &&
        (candidate.event === 'workflow_run' ||
          candidate.event === 'workflow_dispatch') &&
        candidate.head_branch === 'main' &&
        candidate.conclusion !== 'skipped',
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (!run) return { state: 'Unverified', sha };
  const source = { sha, href: run.html_url };
  if (run.status !== 'completed') return { ...source, state: 'In progress' };
  if (run.conclusion === 'failure')
    return {
      sha,
      state: 'Workflow failed',
      href: run.run_attempt
        ? `${run.html_url}/attempts/${run.run_attempt}`
        : run.html_url,
    };
  if (run.conclusion !== 'success') return { ...source, state: 'Unverified' };
  const {
    data: { jobs },
  } = await actions.listJobsForWorkflowRunAttempt({
    ...target,
    run_id: run.id,
    attempt_number: run.run_attempt ?? 1,
  });
  const probe = jobs
    .find((job) => job.name === 'deploy' && job.conclusion === 'success')
    ?.steps?.find(
      (step) => step.name === 'Verify the deployed console is serving',
    );
  return probe?.conclusion === 'success' && probe.completed_at
    ? { ...source, state: 'Verified', at: probe.completed_at }
    : { ...source, state: 'Unverified' };
}

async function productionEvidence(
  target: Target,
  sha: string,
  token: string,
): Promise<Evidence> {
  // The console App grant does not request deployments. Use only the
  // signed-in operator's existing GitHub access for production reports.
  const { repos } = createGithubUserClient(token).rest;
  const { data } = await repos.listDeployments({
    ...target,
    sha,
    environment: 'production',
    per_page: 1,
  });
  const deployment = data[0];
  if (
    !deployment ||
    deployment.sha !== sha ||
    deployment.environment.toLowerCase() !== 'production' ||
    deployment.transient_environment ||
    deployment.production_environment === false
  )
    return { state: 'Unverified', sha };
  const response = await repos.listDeploymentStatuses({
    ...target,
    deployment_id: deployment.id,
    per_page: 1,
  });
  const status = response.data[0];
  if (!status) return { state: 'Unverified', sha };
  return {
    sha,
    href: status.log_url || status.target_url || status.url,
    at: status.created_at,
    state:
      status.state === 'success'
        ? 'Reported'
        : status.state === 'error' || status.state === 'failure'
          ? 'Failed'
          : status.state === 'inactive'
            ? 'Inactive'
            : 'In progress',
  };
}

export async function inspectDeployment(
  repository: string,
  number: number,
): Promise<Evidence> {
  const session = await requireAdmin();
  const watched = getWatchedRepos().find(
    (item) => repoKey(item) === repository,
  );
  if (!watched || !Number.isSafeInteger(number) || number < 1)
    return { state: 'Unavailable' };
  try {
    const target = { owner: watched.owner, repo: watched.name };
    const { data: pr } = await getGithubClient().rest.pulls.get({
      ...target,
      pull_number: number,
    });
    const sha = pr.merge_commit_sha;
    if (!pr.merged || !sha || !/^[a-f0-9]{40}$/.test(sha))
      return { state: 'Unverified' };
    if (repository === controlPlaneRepository())
      return await consoleEvidence(target, sha);
    const token = githubAccessTokenFor(
      await withFreshGithubAccessToken(session),
    );
    return token
      ? await productionEvidence(target, sha, token)
      : { state: 'Unavailable', sha };
  } catch {
    return { state: 'Unavailable' };
  }
}
