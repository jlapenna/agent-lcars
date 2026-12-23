import type { ItemRunView, ItemView } from '@agent-lcars/work/derive';
import { cache } from 'react';

import {
  completedDelivery,
  deployLabel,
  deployRuns,
} from '../../lib/deploy-status';
import { getWatchedRepos } from '../../lib/github-client';
import { createOrchestratorRuntime } from '../../lib/orchestrator-runtime';
import { repoKey } from '../../lib/watched-repo';
import { RelativeTime } from '../relative-time';
import { resultRefs } from './result-refs';
import { pullRequest } from './thread-history';

export function githubAnchor(id: string) {
  const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,9})$/.exec(id);
  if (!match) return;
  const repo = getWatchedRepos().find((r) => repoKey(r) === match[1]);
  return repo ? { repo, number: Number(match[2]) } : undefined;
}

export const readPull = cache(async (repo: string, issue: number) =>
  createOrchestratorRuntime()
    .store.readGithubAnchorProjection({ repo, issue })
    .catch(() => undefined),
);

/** A completed binding is evidence even when the run reports no URL. */
export function deliveryRefs(run: ItemRunView, admin: boolean) {
  const refs = resultRefs(run.result);
  const binding = admin && completedDelivery(run.delivery);
  if (
    binding &&
    !refs.some(
      (ref) => pullRequest(ref) === binding.repo + '#' + binding.number,
    )
  ) {
    refs.push(`https://github.com/${binding.repo}/pull/${binding.number}`);
  }
  return refs;
}

// Keep the most recent ten distinct PRs in both views. All other outputs
// stay available as plain links, without extra projection reads.
export function recentPulls(refs: string[]) {
  const pulls = new Map<string, string>();
  for (const href of refs) {
    const key = pullRequest(href);
    if (!key) continue;
    pulls.delete(key);
    pulls.set(key, href);
  }
  return new Map([...pulls].slice(-10));
}

export async function DeployStatus({
  item,
  prKey,
  mergeCommit,
}: {
  item?: ItemView;
  prKey: string;
  mergeCommit?: string;
}) {
  const anchor = githubAnchor(prKey);
  if (!anchor) return null;
  const repo = repoKey(anchor.repo);
  const binding = item?.runs
    .map((run) => completedDelivery(run.delivery))
    .find((d) => d?.repo === repo && d.number === anchor.number);
  let revision = mergeCommit ?? binding?.mergeCommit;
  if (!revision) {
    const pr = await readPull(repo, anchor.number);
    if (pr?.kind !== 'pr' || !pr.mergedAt) return null;
    revision = pr.mergeCommit;
  }
  const [runs] = revision
    ? await deployRuns([{ repo, mergeCommit: revision }])
    : [];
  return (
    <div>
      <small>
        {prKey}
        {revision && ' · ' + revision.slice(0, 8)}{' '}
        {runs?.length
          ? null
          : runs
            ? '· No deploy recorded'
            : '· Deploy status unavailable'}
      </small>
      {runs?.map((run) => (
        <div key={run.workflow}>
          <a
            href={`https://github.com/${repo}/actions/runs/${run.run}/attempts/${run.attempt}`}
            target="_blank"
            rel="noreferrer"
          >
            {run.workflow} · {deployLabel(run.status)} ↗
          </a>{' '}
          <small>
            <RelativeTime iso={run.updatedAt} variant="compact" />
          </small>
        </div>
      ))}
    </div>
  );
}
