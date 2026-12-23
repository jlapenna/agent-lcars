'use server';

import { slotItemId } from '@agent-lcars/work';

import { auth } from '@/auth';
import { acceptanceHistory, assessAcceptance } from '@/lib/acceptance';
import { createAdminAction } from '@/lib/auth-guards';
import { REPO_HEADER } from '@/lib/github-app-tokens';
import { getGithubClient, parseRepoFilterParam } from '@/lib/github-client';
import { resolvePrincipal } from '@/lib/work-grants';

import { getItem } from '../work/actions';

const requireAdmin = createAdminAction(auth);

// A client-supplied PR number alone never grants access to the App's reads.
export async function inspectAcceptance(
  repo: string,
  number: number,
  workId?: string,
) {
  const session = workId === undefined ? await requireAdmin() : await auth();
  const grant = session?.user?.login
    ? resolvePrincipal('github:' + session.user.login)
    : undefined;
  const canCreate =
    grant?.scopes.includes('work.operator') &&
    grant.pipelines.includes('codex');
  if (workId !== undefined) {
    const [err, item] = await getItem({ id: workId });
    if (
      err ||
      !item.runs.some(
        (r) => r.delivery?.repo === repo && r.delivery.number === number,
      )
    )
      return null;
  }
  const watched = parseRepoFilterParam(repo);
  if (
    !watched ||
    typeof repo !== 'string' ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    return null;
  const client = getGithubClient();
  const params = {
    owner: watched.owner,
    repo: watched.name,
    pull_number: number,
    headers: { [REPO_HEADER]: repo },
  };
  try {
    const reviews = await client.paginate(client.rest.pulls.listReviews, {
      ...params,
      per_page: 100,
    });
    const history = acceptanceHistory(reviews);
    const { data: pr } = await client.rest.pulls.get(params);
    const head = pr.head.sha;
    const checks =
      history[0]?.commit === head && history[0].rows.some((row) => row.check)
        ? await client
            .paginate(client.rest.checks.listForRef, {
              owner: watched.owner,
              repo: watched.name,
              headers: params.headers,
              ref: head,
              per_page: 100,
              filter: 'latest',
            })
            .catch(() => [])
        : [];
    return {
      head,
      regressionId:
        canCreate && pr.merged && pr.merged_at
          ? await slotItemId(
              'regression:' + repo + '#' + number + '@' + head,
              new Date(pr.merged_at),
            )
          : undefined,
      history: assessAcceptance(history.slice(0, 10), head, checks),
    };
  } catch {
    return null;
  }
}
