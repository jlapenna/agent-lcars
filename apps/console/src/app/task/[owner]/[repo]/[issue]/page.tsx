import { logger } from '@agent-lcars/logging';
import { notFound } from 'next/navigation';

import { anchorSessionReads } from '../../../../../lib/anchor-sessions';
import { readHandoffView } from '../../../../../lib/handoffs';
import { getTaskDetail } from '../../../../../lib/task-detail';
import { consolePage } from '../../../../console-page';
import {
  ITEM_PAGE,
  type ItemDetail,
  ItemPageContent,
} from '../../../../item/item-page';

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
export default consolePage<PageProps>({
  ...ITEM_PAGE,
  access: 'admin',
  async render({ route, session }) {
    const { owner, repo, issue } = await route.params;
    const issueNumber = Number(issue);
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      notFound();
    }

    const [task, handoff] = await Promise.all([
      getTaskDetail(owner, repo, issueNumber),
      readHandoffView(
        anchorSessionReads,
        { kind: 'github', repo: `${owner}/${repo}`, issue: issueNumber },
        // An admin page: every session's details.
        'all',
        (error) =>
          logger.error(
            'agent-lcars: handoff unreadable for %s/%s#%s; serving the item without it: %s',
            owner,
            repo,
            issueNumber,
            String(error),
          ),
      ),
    ]);

    if (task.status === 'not-found') {
      notFound();
    }

    const detail: ItemDetail =
      task.status === 'ok'
        ? { status: 'ok', task }
        : { status: 'error', message: task.warning };
    const repoKey =
      task.status === 'ok' ? `${task.repo.owner}/${task.repo.name}` : undefined;

    return {
      // `task.status === 'ok'` reports the real age of the cached sources it
      // was built from (see `getTaskDetail`'s own doc comment on
      // `generatedAt`) - only the 'error' case (nothing was fetched at all)
      // falls back to the render time.
      dataAt:
        task.status === 'ok' ? task.generatedAt : new Date().toISOString(),
      // The item's own title, as on `/work/<id>`: the page's one heading.
      title: task.status === 'ok' ? task.item.title : `#${issueNumber}`,
      subtitle:
        task.status === 'ok'
          ? `${task.item.kind === 'pr' ? 'Pull request' : 'Issue'} · ${repoKey}#${task.item.number}`
          : `${owner}/${repo}#${issueNumber}`,
      // The rail and phone menu keep the item's repository.
      scope: { repoFilter: `${owner}/${repo}` },
      utilities: {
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
      },
      body: (
        <ItemPageContent
          detail={detail}
          handoff={handoff}
          canViewSessions={session.user?.isAdmin === true}
        />
      ),
    };
  },
});
