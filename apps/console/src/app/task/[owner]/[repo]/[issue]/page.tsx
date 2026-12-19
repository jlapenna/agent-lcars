import { notFound } from 'next/navigation';

import { assertAdmin } from '@/lib/auth-guards';

import { auth } from '../../../../../auth';
import { getWatchedRepos } from '../../../../../lib/github-client';
import { getTaskDetail } from '../../../../../lib/task-detail';
import { repoScopedConsoleHrefs } from '../../../../console-hrefs';
import {
  type ItemDetail,
  ItemPage,
  ItemPageLoading,
} from '../../../../item/item-page';
import { NavSuspense } from '../../../../nav-suspense';

interface PageProps {
  params: Promise<{ owner: string; repo: string; issue: string }>;
}

/**
 * A GitHub-anchored work item's address (agent-lcars#306, and the same need
 * agent-lcars#264 describes): `/task/<owner>/<repo>/<issue>` resolves a
 * durable server-owned anchor by its own identity, independent of whether it
 * remains selected for the open-item board. Closed anchors stay addressable;
 * this page does not query GitHub while rendering. Admin only. The page body
 * is the one item page `/work/<id>` also renders.
 */
async function TaskDetailPageContent({ params }: PageProps) {
  const session = await auth();
  assertAdmin(session, '/login');

  const { owner, repo, issue } = await params;
  const issueNumber = Number(issue);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    notFound();
  }

  const task = await getTaskDetail(owner, repo, issueNumber);

  if (task.status === 'not-found') {
    notFound();
  }

  const detail: ItemDetail =
    task.status === 'ok'
      ? { status: 'ok', task }
      : { status: 'error', message: task.warning };
  const repoKey =
    task.status === 'ok' ? `${task.repo.owner}/${task.repo.name}` : undefined;

  return (
    <ItemPage
      detail={detail}
      // `task.status === 'ok'` reports the real age of the cached sources it
      // was built from (see `getTaskDetail`'s own doc comment on
      // `generatedAt`) - only the 'error' case (nothing was fetched at all)
      // falls back to the render time.
      dataAt={
        task.status === 'ok' ? task.generatedAt : new Date().toISOString()
      }
      // The item's own title, as on `/work/<id>`: the page's one heading.
      title={task.status === 'ok' ? task.item.title : `#${issueNumber}`}
      subtitle={
        task.status === 'ok'
          ? `${task.item.kind === 'pr' ? 'Pull request' : 'Issue'} · ${repoKey}#${task.item.number}`
          : `${owner}/${repo}#${issueNumber}`
      }
      canViewSessions={session.user.isAdmin === true}
      utilities={{
        watchedRepos: getWatchedRepos(),
        initialRepoKey: repoKey,
        // Quick task evidence identities: the quick task records which item
        // it was filed from.
        sourceIdentities:
          task.status === 'ok'
            ? [
                {
                  label: task.item.kind === 'pr' ? 'Pull request' : 'Task',
                  value: `${repoKey}#${task.item.number}`,
                },
              ]
            : [],
        refreshesAuthoritativeQueue: true,
        navigationHrefs: repoScopedConsoleHrefs(`${owner}/${repo}`),
      }}
    />
  );
}

// `cacheComponents` requires uncached data access to sit inside a Suspense
// boundary, same as /sessions/[id] - see that page's identical comment.
export default function TaskDetailPage({ params }: PageProps) {
  return (
    <NavSuspense fallback={<ItemPageLoading />}>
      <TaskDetailPageContent params={params} />
    </NavSuspense>
  );
}
