'use server';

import { slotItemId } from '@agent-lcars/work';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { reviewSnapshot } from '@/lib/factory-github';
import { parseRepoFilterParam } from '@/lib/github-client';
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
  try {
    const { pr, head, history } = await reviewSnapshot(repo, number);
    return {
      head,
      regressionId:
        canCreate && pr.merged && pr.merged_at
          ? await slotItemId(
              'regression:' + repo + '#' + number + '@' + head,
              new Date(pr.merged_at),
            )
          : undefined,
      history,
    };
  } catch {
    return null;
  }
}
