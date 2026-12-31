import 'server-only';

import { logger } from '@agent-lcars/logging';
import { ownsCompletedDelivery } from '@agent-lcars/orchestrator';
import { required } from '@agent-lcars/util-server';
import { type ItemView, latestRun } from '@agent-lcars/work/derive';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { controlPlaneRepository, isControlPlaneRepository } from './deployment';
import { getGithubClient } from './github-client';

const sha = z.string().regex(/^[0-9a-f]{40}$/u);
const workflow = z
  .string()
  .max(255)
  .regex(/^deploy(?:-[\w.-]+)?\.ya?ml$/u);
const phase = z.enum(['requested', 'in_progress', 'completed']);
const id = z.number().int().positive();
const observation = z.object({
  workflow,
  run: id,
  attempt: id,
  phase,
  status: z.string().min(1).max(64),
  updatedAt: z.iso.datetime(),
});
type DeployObservation = z.infer<typeof observation>;
const observations = z.array(observation).max(100);
interface Revision {
  repo: string;
  mergeCommit: string;
}

const payloadSchema = z.object({
  action: phase,
  repository: z.object({ full_name: z.string(), default_branch: z.string() }),
  workflow_run: z.object({
    id,
    run_attempt: id,
    path: z.string(),
    head_repository: z.object({ full_name: z.string() }),
    head_branch: z.string(),
    head_sha: sha,
    event: z.enum(['push', 'workflow_dispatch', 'workflow_run']),
    display_title: z.string(),
    conclusion: z.string().min(1).max(64).nullable(),
    updated_at: z.iso.datetime(),
  }),
});

/** Only the push event binds head_sha to the source. A chained workflow
 * runs on the current default branch, even when deploying an older commit. */
export function deployEvent(event: string, payload: unknown) {
  if (event !== 'workflow_run') return;
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return;
  const { action, repository, workflow_run: run } = parsed.data;
  const repo = repository.full_name;
  const path = run.path.split('/');
  const file = workflow.safeParse(path[2]);
  if (
    !file.success ||
    path.length !== 3 ||
    path[0] !== '.github' ||
    path[1] !== 'workflows' ||
    run.head_repository.full_name !== repo ||
    run.head_branch !== repository.default_branch ||
    !isControlPlaneRepository(repo)
  )
    return;

  let mergeCommit = run.head_sha;
  if (run.event !== 'push') {
    const markers = [...run.display_title.matchAll(/\[source:([^\]]*)\]/gu)];
    const source = sha.safeParse(markers[0]?.[1]);
    if (markers.length !== 1 || !source.success) return;
    mergeCommit = source.data;
  }
  const entry: DeployObservation = {
    workflow: file.data,
    run: run.id,
    attempt: run.run_attempt,
    phase: action,
    status:
      action === 'completed'
        ? (run.conclusion ?? 'unknown')
        : action === 'requested'
          ? 'queued'
          : 'in_progress',
    updatedAt: run.updated_at,
  };
  return { repo, mergeCommit, entry };
}

// Even a successful deploy-console run can skip the entire rollout when
// superseded. Verify the serving check on this attempt, never the latest one.
async function consoleStatus(repo: string, entry: DeployObservation) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) return 'unverified';
  const { data } =
    await getGithubClient().rest.actions.listJobsForWorkflowRunAttempt({
      owner,
      repo: name,
      run_id: entry.run,
      attempt_number: entry.attempt,
      per_page: 100,
    });
  const job = data.jobs.find((j) => j.name === 'deploy');
  const check = job?.steps?.find(
    (s) => s.name === 'Verify the deployed console is serving',
  );
  if (job?.conclusion === 'skipped' || check?.conclusion === 'skipped')
    return 'skipped';
  if (job?.conclusion === 'success' && check?.conclusion === 'success')
    return 'verified';
  return 'unverified';
}

let database: Firestore | undefined;
function db() {
  return (database ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  }));
}

function document({ repo, mergeCommit }: Revision) {
  return db()
    .collection('github-deploy-runs')
    .doc(encodeURIComponent(repo) + '@' + mergeCommit);
}

function applyDeployObservation(
  current: DeployObservation[],
  entry: DeployObservation,
) {
  const previous = current.find((r) => r.workflow === entry.workflow);
  if (previous) {
    const order =
      entry.run - previous.run ||
      entry.attempt - previous.attempt ||
      phase.options.indexOf(entry.phase) -
        phase.options.indexOf(previous.phase);
    if (order < 0 || (order === 0 && previous.status !== 'unverified')) return;
  }
  return observations.parse([...current.filter((r) => r !== previous), entry]);
}

export async function recordDeployEvent(event: string, payload: unknown) {
  const deploy = deployEvent(event, payload);
  if (!deploy) return;
  const { repo, entry } = deploy;
  if (
    entry.workflow === 'deploy-console.yml' &&
    repo === controlPlaneRepository() &&
    entry.status === 'success'
  ) {
    try {
      entry.status = await consoleStatus(repo, entry);
    } catch (error) {
      logger.warn(
        'agent-lcars: could not verify deploy attempt',
        entry.run,
        error,
      );
      entry.status = 'unverified';
    }
  }
  const ref = document(deploy);
  await db().runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const next = applyDeployObservation(
      observations.parse(snapshot.get('runs') ?? []),
      entry,
    );
    if (next) tx.set(ref, { runs: next });
  });
}

export function completedDelivery(
  delivery: ItemView['runs'][number]['delivery'],
) {
  if (
    delivery?.state !== 'complete' ||
    !delivery.mergeCommit ||
    !isControlPlaneRepository(delivery.repo)
  )
    return;
  return {
    repo: delivery.repo,
    mergeCommit: delivery.mergeCommit,
    number: delivery.number,
  };
}

export async function deployRuns(
  revisions: Revision[],
): Promise<(DeployObservation[] | undefined)[]> {
  if (!revisions.length) return [];
  try {
    const snapshots = await db().getAll(...revisions.map(document));
    return snapshots.map(
      (s) => observations.safeParse(s.get('runs') ?? []).data,
    );
  } catch (error) {
    logger.error('agent-lcars: deploy status read failed', error);
    return revisions.map(() => undefined);
  }
}

export function deployLabel(status: string) {
  switch (status) {
    case 'verified':
      return 'Deploy verified';
    case 'unverified':
      return 'Deploy unverified';
    case 'skipped':
      return 'Deploy skipped';
    case 'success':
      return 'Deploy workflow passed';
    case 'failure':
      return 'Deploy workflow failed';
    case 'in_progress':
      return 'Deploy workflow running';
    default:
      return 'Deploy workflow ' + status.replaceAll('_', ' ');
  }
}

export async function deploySummaries(items: ItemView[]) {
  const targets = items.flatMap((item) => {
    const latest = latestRun(item.runs);
    const revision = completedDelivery(
      latest?.delivery ??
        (latest && ownsCompletedDelivery(item.delivery, latest)
          ? item.delivery
          : undefined),
    );
    return revision ? [{ ...revision, id: item.id }] : [];
  });
  const runs = await deployRuns(targets);
  const labels = new Map<string, string>();
  targets.forEach(({ id }, index) => {
    const entries = runs[index];
    if (!entries) labels.set(id, 'Deploy status unavailable');
    else if (entries.length)
      labels.set(
        id,
        [...new Set(entries.map((r) => deployLabel(r.status)))].join(' · '),
      );
  });
  return labels;
}
