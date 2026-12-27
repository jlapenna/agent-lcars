import { logger } from '@agent-lcars/logging';
import { workIdSchema } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';
import { notFound } from 'next/navigation';

import { anchorSessionReads } from '@/lib/anchor-sessions';
import { getWatchedRepos } from '@/lib/github-client';
import { readHandoffView } from '@/lib/handoffs';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { consolePage } from '../../console-page';
import { formatRelativeTime } from '../../format';
import {
  ITEM_PAGE,
  type ItemDetail,
  ItemPageContent,
} from '../../item/item-page';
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
export default consolePage<PageProps>({
  ...ITEM_PAGE,
  access: 'signed-in',
  async render({ route, session }) {
    const { id } = await route.params;
    const admin = session.user?.isAdmin === true;
    const grant =
      session.user?.login !== undefined
        ? resolvePrincipal(`github:${session.user.login}`, workGrants())
        : undefined;
    const canCreateWork = grant?.scopes.includes('work.operator') === true;
    const [[err, item], handoff] = await Promise.all([
      getItem({ id, timeline: 'full' }),
      // The item carries its handoff scoped to its own repository; an admin
      // reads every session's details, as on `/task`.
      admin && workIdSchema.safeParse(id).success
        ? readHandoffView(
            anchorSessionReads,
            { kind: 'work', id },
            'all',
            (error) =>
              logger.error(
                'agent-lcars: handoff unreadable for work %s; serving the item without it: %s',
                id,
                String(error),
              ),
          )
        : undefined,
    ]);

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

    const canDispatch =
      detail.status === 'ok' && detail.item !== undefined
        ? canCreateWork &&
          grant?.pipelines.includes(detail.item.spec.pipeline) === true
        : false;

    return {
      title: detail.status === 'ok' ? workTitle(detail.item) : undefined,
      subtitle:
        detail.status === 'ok'
          ? `Work item · ${id} · updated ${formatRelativeTime(detail.item.updatedAt)}`
          : `Work item · ${id}`,
      utilities: {
        // Like `/work` itself, this route admits signed-in users without a
        // work.operator grant, so creation is only offered when the
        // principal actually holds it (same resolution as work/page.tsx).
        includeQuickTask: canCreateWork,
      },
      body: (
        <ItemPageContent
          detail={detail}
          handoff={handoff}
          canViewSessions={admin}
          canOperate={canCreateWork}
          canDispatch={canDispatch}
          watchedRepos={canCreateWork ? getWatchedRepos() : []}
        />
      ),
    };
  },
});
