import 'server-only';

import { logger } from '@agent-lcars/logging';
import { type Run, taskKey } from '@agent-lcars/orchestrator';
import { latestRun } from '@agent-lcars/work/derive';

import {
  actionItemFromGithubAnchorProjection,
  type ActionItemsResult,
  sortActionItems,
} from './action-items';
import { isSelectedGithubAnchorProjection } from './github-anchor-selector';
import { getWatchedRepos } from './github-client';
import { readGithubHumanDecision } from './github-human-decision';
import { readHandoffActions } from './handoff-summary-work';
import { createOrchestratorRuntime } from './orchestrator-runtime';

/** Every page is bounded at the datastore boundary.  Do not turn this into a
 * one-shot limited read: queue selection must see an older actionable anchor
 * even when newer unrelated projections fill the first page. */
const OPEN_ANCHOR_PAGE_SIZE = 200;

/**
 * Bridge, Inbox, and Work use this one server-owned queue projection. The
 * only GitHub-derived values are durable webhook snapshots already accepted
 * by the control plane; this function never constructs an Octokit client.
 */
const QUESTIONS_UNREAD =
  'Some GitHub questions could not be read; those items are listed without them.';

export async function getAuthoritativeQueueItems(): Promise<ActionItemsResult> {
  const { store } = createOrchestratorRuntime();
  const anchors = [];
  let cursor: Parameters<
    typeof store.listOpenGithubAnchorProjectionPage
  >[0]['cursor'];
  do {
    const page = await store.listOpenGithubAnchorProjectionPage({
      limit: OPEN_ANCHOR_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    anchors.push(...page.projections);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  const repositories = new Map(
    getWatchedRepos().map((repository) => [
      `${repository.owner}/${repository.name}`,
      repository,
    ]),
  );
  const selected = anchors.flatMap((anchor) => {
    const repository = repositories.get(anchor.anchor.repo);
    return repository !== undefined &&
      isSelectedGithubAnchorProjection(anchor, repository)
      ? [actionItemFromGithubAnchorProjection(anchor, repository)]
      : [];
  });
  // One batched read of every needs-human item's runs, not a query each. A
  // failed read leaves each item as it is, as a failed per-item read did.
  const needsHuman = selected
    .filter((item) => item.actionTypes.includes('needs-human'))
    .map((item) => ({
      repo: `${item.repo.owner}/${item.repo.name}`,
      issue: item.number,
    }));
  const runsByTask =
    needsHuman.length === 0
      ? new Map<string, Run[]>()
      : await store.listRunsForTasks(needsHuman).catch(() => undefined);
  const warnings = new Set<string>();
  const items = await Promise.all(
    selected.map(async (item) => {
      if (!item.actionTypes.includes('needs-human')) return item;
      try {
        if (runsByTask === undefined) throw new Error('runs unavailable');
        const run = latestRun(
          runsByTask.get(
            taskKey({
              repo: `${item.repo.owner}/${item.repo.name}`,
              issue: item.number,
            }),
          ) ?? [],
        );
        if (!run) return item;
        if (
          run.params?.['replyExpectedParkedRunId'] &&
          run.result?.summary !== 'park'
        ) {
          const actionTypes = item.actionTypes.filter(
            (type) => type !== 'needs-human',
          );
          const replyFailed =
            run.state === 'lost' ||
            (run.state === 'finished' && !run.result?.ok);
          if (replyFailed && !actionTypes.includes('run-failed'))
            actionTypes.push('run-failed');
          return {
            ...item,
            actionTypes,
            ...(replyFailed && {
              decisionRunId: run.runId,
            }),
          };
        }
        const [actions, decision] = await Promise.all([
          readHandoffActions(store, run),
          readGithubHumanDecision(store, run),
        ]);
        return {
          ...item,
          ...(run.result?.summary === 'park' && {
            decisionRunId: run.runId,
          }),
          ...(actions ? { humanNeededActions: actions } : {}),
          ...(decision ? { humanDecision: decision } : {}),
        };
      } catch {
        // Optional reading aids must not hide an otherwise readable decision.
        logger.warn('agent-lcars: human-needed summary read unavailable');
        warnings.add(QUESTIONS_UNREAD);
        return item;
      }
    }),
  );
  return {
    items: sortActionItems(items),
    ...(warnings.size > 0 && { warnings: [...warnings] }),
  };
}
