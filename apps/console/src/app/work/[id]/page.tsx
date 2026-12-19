import { workTitle } from '@agent-lcars/work/derive';
import { notFound, redirect } from 'next/navigation';

import { auth } from '@/auth';
import { getWatchedRepos } from '@/lib/github-client';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { formatRelativeTime } from '../../format';
import {
  type ItemDetail,
  ItemPage,
  ItemPageLoading,
} from '../../item/item-page';
import { NavSuspense } from '../../nav-suspense';
import { getItem } from '../actions';

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * A native work item's address. Admits any signed-in user: `getItem` checks
 * the principal's work grant, and the page offers creation only to a
 * `work.operator` and session links only to an admin. The page body is the
 * one item page `/task/<owner>/<repo>/<issue>` also renders.
 */
async function WorkDetailPageContent({ params }: PageProps) {
  const session = await auth();
  if (!session) redirect('/login');

  const { id } = await params;
  const [err, item] = await getItem({ id });

  if (err?.code === 'NOT_FOUND') {
    notFound();
  }

  // `item` is only `undefined` in the error branch below - the tuple's two
  // shapes (`[null, ItemView]` / `[error, undefined]`) are correlated by
  // construction (see `@orpc/next`'s `ServerFunctionResult`), just not by a
  // TypeScript-visible discriminant once destructured into two bindings.
  const detail: ItemDetail =
    err || item === undefined
      ? {
          status: 'error',
          message:
            err?.code === 'UNAUTHORIZED'
              ? 'Your GitHub login has no work grant.'
              : `Could not load this work item: ${err?.message}`,
        }
      : { status: 'ok', item };

  return (
    <ItemPage
      detail={detail}
      title={detail.status === 'ok' ? workTitle(detail.item) : 'Work item'}
      subtitle={
        detail.status === 'ok'
          ? `Work item · ${id} · updated ${formatRelativeTime(detail.item.updatedAt)}`
          : `Work item · ${id}`
      }
      canViewSessions={session.user?.isAdmin === true}
      utilities={{
        watchedRepos: getWatchedRepos(),
        // Like `/work` itself, this route admits signed-in users without a
        // work.operator grant, so creation is only offered when the
        // principal actually holds it (same resolution as work/page.tsx).
        includeQuickTask:
          session.user?.login !== undefined &&
          resolvePrincipal(
            `github:${session.user.login}`,
            workGrants(),
          )?.scopes.includes('work.operator') === true,
      }}
    />
  );
}

export default function WorkDetailPage({ params }: PageProps) {
  return (
    <NavSuspense fallback={<ItemPageLoading />}>
      <WorkDetailPageContent params={params} />
    </NavSuspense>
  );
}
