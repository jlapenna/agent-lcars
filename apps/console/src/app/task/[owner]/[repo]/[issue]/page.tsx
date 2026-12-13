import { Text } from '@mantine/core';
import { notFound } from 'next/navigation';

import { assertAdmin } from '@/lib/auth-guards';

import { auth } from '../../../../../auth';
import { getWatchedRepos } from '../../../../../lib/github-client';
import type { QuickTaskSourceIdentity } from '../../../../../lib/quick-task-evidence';
import { getTaskDetail } from '../../../../../lib/task-detail';
import { ConsoleCommandUtilities } from '../../../../console-command-utilities';
import { repoScopedConsoleHrefs } from '../../../../console-hrefs';
import { DetailWorkspace } from '../../../../detail-workspace';
import { NavSuspense } from '../../../../nav-suspense';
import { NavPageLoading } from '../../../../page-loading';
import { withConsolePageShell } from '../../../../with-console-page-shell';
import { LogicalWorkCard } from '../../../logical-work-card';
import { ReviewWait } from '../../../review-wait';

interface PageProps {
  params: Promise<{ owner: string; repo: string; issue: string }>;
}

interface TaskDetailViewProps {
  detail: Awaited<ReturnType<typeof getTaskDetail>>;
  generatedAt: string;
  owner: string;
  repo: string;
  title: string;
  subtitle: string;
}

/** Quick task evidence identities for a task detail page - factored out
 * since the header's desktop and mobile utility blocks both need it. */
function taskSourceIdentities(
  detail: Awaited<ReturnType<typeof getTaskDetail>>,
): QuickTaskSourceIdentity[] {
  if (detail.status !== 'ok') return [];
  return [
    {
      label: detail.item.kind === 'pr' ? 'Pull request' : 'Task',
      value: `${detail.repo.owner}/${detail.repo.name}#${detail.item.number}`,
    },
  ];
}

function TaskDetailViewContent({ detail }: TaskDetailViewProps) {
  return (
    <DetailWorkspace
      ariaLabel="Task"
      warnings={detail.status === 'error' ? false : undefined}
    >
      {detail.status === 'error' && (
        <Text size="sm" c="orange" data-testid="task-detail-error">
          {detail.warning}
        </Text>
      )}
      {detail.status === 'ok' &&
        detail.item.kind === 'pr' &&
        detail.anchorState === 'open' && (
          <ReviewWait
            repo={`${detail.repo.owner}/${detail.repo.name}`}
            number={detail.item.number}
          />
        )}
      {detail.status === 'ok' && (
        <LogicalWorkCard
          work={detail.work}
          runs={detail.runs}
          anchorState={detail.anchorState}
          spec={detail.spec}
          history={detail.history}
          item={detail.item}
          framed={false}
        />
      )}
    </DetailWorkspace>
  );
}

const TaskDetailView = withConsolePageShell(
  TaskDetailViewContent,
  ({ detail, generatedAt, owner, repo, title, subtitle }) => ({
    current: 'deck',
    dataAt: generatedAt,
    title,
    subtitle,
    utilities: (
      <>
        {/* Item actions deliberately stay on the LogicalWorkCard body
            (#1928); the header dots carry only the shared console utilities. */}
        <div className="task-utilities task-utilities--desktop console-utilities--desktop">
          <ConsoleCommandUtilities
            watchedRepos={getWatchedRepos()}
            initialRepoKey={
              detail.status === 'ok'
                ? `${detail.repo.owner}/${detail.repo.name}`
                : undefined
            }
            sourceIdentities={taskSourceIdentities(detail)}
            refreshesAuthoritativeQueue
          />
        </div>
        <div className="task-utilities task-utilities--mobile console-utilities--mobile">
          <ConsoleCommandUtilities
            watchedRepos={getWatchedRepos()}
            initialRepoKey={
              detail.status === 'ok'
                ? `${detail.repo.owner}/${detail.repo.name}`
                : undefined
            }
            sourceIdentities={taskSourceIdentities(detail)}
            refreshesAuthoritativeQueue
            includeNavigation
            navigationHrefs={repoScopedConsoleHrefs(`${owner}/${repo}`)}
          />
        </div>
      </>
    ),
  }),
);

/**
 * The stable canonical task link (agent-lcars#306, and the same need
 * agent-lcars#264 describes): `/task/<owner>/<repo>/<issue>` resolves a
 * durable server-owned anchor by its own identity, independent of whether it
 * remains selected for the open-item board. Closed anchors stay addressable;
 * this page does not query GitHub while rendering.
 */
async function TaskDetailPageContent({ params }: PageProps) {
  const session = await auth();
  assertAdmin(session, '/login');

  const { owner, repo, issue } = await params;
  const issueNumber = Number(issue);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    notFound();
  }

  const detail = await getTaskDetail(owner, repo, issueNumber);

  if (detail.status === 'not-found') {
    notFound();
  }

  // `detail.status === 'ok'` reports the real age of the cached sources it
  // was built from (see `getTaskDetail`'s own doc comment on `generatedAt`)
  // - only the 'error' case (nothing was fetched at all) falls back to the
  // render time.
  const generatedAt =
    detail.status === 'ok' ? detail.generatedAt : new Date().toISOString();
  const title =
    detail.status === 'ok'
      ? `Task #${detail.item.number}`
      : `Task #${issueNumber}`;
  const subtitle =
    detail.status === 'ok'
      ? `${detail.repo.owner}/${detail.repo.name} · ${detail.item.kind === 'pr' ? 'Pull request' : 'Issue'}`
      : `${owner}/${repo}`;

  return (
    <TaskDetailView
      detail={detail}
      generatedAt={generatedAt}
      owner={owner}
      repo={repo}
      title={title}
      subtitle={subtitle}
    />
  );
}

// `cacheComponents` requires uncached data access to sit inside a Suspense
// boundary, same as /sessions/[id] - see that page's identical comment.
export default function TaskDetailPage({ params }: PageProps) {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="deck"
          title="Task detail"
          className="deck-page-shell"
          rows={4}
        />
      }
    >
      <TaskDetailPageContent params={params} />
    </NavSuspense>
  );
}
