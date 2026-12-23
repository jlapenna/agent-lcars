import { isSourceManagedWork, workRepository } from '@agent-lcars/work';
import type { ItemView } from '@agent-lcars/work/derive';

import {
  INVALID_TASK_METADATA,
  LIVE_RUNS_UNAVAILABLE,
  RECENT_RUNS_UNAVAILABLE,
} from '../../lib/agent-activity';
import {
  getCachedAgentActivity,
  getCachedQueueItems,
} from '../../lib/dashboard-data';
import { getNativeInboxCards } from '../../lib/native-inbox';
import { buildQueueView } from '../../lib/queue-view';
import { getRunnerSessionsByRunId } from '../../lib/runner-sessions';
import { repoItemKey, repoKey } from '../../lib/watched-repo';
import { mayAccessStoredWork } from '../../lib/work-authorization';
import { isWorkOperatorPrincipal } from '../../lib/work-mint';
import { listItems } from './actions';
import { context } from './context';
import { failureGroups } from './failure-groups';
import { scanWorkPages, WORK_SCAN_FILL } from './work-list-scan';

async function githubWork(repo?: string) {
  const [queue, activity] = await Promise.all([
    getCachedQueueItems(),
    getCachedAgentActivity(),
  ]);
  const { liveRuns, recentRuns } = activity.data;
  const { sessionsByRunId, warnings } = await getRunnerSessionsByRunId([
    ...liveRuns,
    ...recentRuns,
  ]);
  const view = buildQueueView(queue.data.items, activity.data, sessionsByRunId);
  const decisions = new Set(view.yourQueue);
  return {
    items: view.items
      .filter((item) => !repo || repoKey(item.repo) === repo)
      .flatMap((item) => {
        const id = repoItemKey(item.repo, item.number);
        const review = decisions.has(item);
        if (!review && !view.liveRunByItemKey.has(id) && item.kind !== 'pr')
          return [];
        return [{ id, item, review }];
      }),
    // Autoscaler and recovery deadline notices belong in Diagnostics.
    partial:
      warnings.length > 0 ||
      activity.data.warnings.some((warning) =>
        [
          LIVE_RUNS_UNAVAILABLE,
          RECENT_RUNS_UNAVAILABLE,
          INVALID_TASK_METADATA,
        ].includes(warning),
      ),
  };
}

async function recentWork(
  repo: string | undefined,
  includeAutomation: boolean,
) {
  // Share the operator-filtered read. Keep scanning for developer tasks
  // even if the entire first page consists of scheduled jobs.
  const sample: ItemView[] = [];
  const minimumSample = includeAutomation ? 200 : 0;
  const page = await scanWorkPages<ItemView, { message: string }>({
    cursor: undefined,
    scan: true,
    minimumSample,
    list: async (cursor) => {
      const [error, data] = await listItems({
        repo,
        cursor,
        limit: Math.max(WORK_SCAN_FILL, minimumSample - sample.length),
      });
      if (error) return { error };
      if (includeAutomation) sample.push(...data.items);
      return { page: data };
    },
    matches: (item) =>
      item.origin.channel !== 'cron' &&
      item.spec.pipeline !== 'goose' &&
      !isSourceManagedWork({ spec: item.spec, origin: item.origin }) &&
      item.issue?.state !== 'closed',
  });
  if ('error' in page) throw new Error(page.error.message);
  const items = sample.slice(0, minimumSample);
  return {
    ...page,
    items: page.items.slice(0, WORK_SCAN_FILL),
    automation: includeAutomation
      ? {
          groups: failureGroups(items),
          sampleSize: items.length,
          truncated: sample.length > items.length || !!page.nextCursor,
        }
      : undefined,
  };
}

async function decisions(repo?: string) {
  const { runtime, principal } = await context();
  if (!isWorkOperatorPrincipal(principal))
    throw new Error('Work grant unavailable');
  const cards = await getNativeInboxCards(runtime.store, principal);
  return cards.flatMap(({ work, queued, kind }) =>
    queued &&
    kind === 'decision' &&
    mayAccessStoredWork(principal, { origin: work.origin, spec: work.spec }) &&
    (!repo || workRepository(work.spec) === repo)
      ? [{ ...work, id: work.anchor.workId, sessions: [] }]
      : [],
  );
}

export async function developerData(
  repo: string | undefined,
  admin: boolean,
  includeAutomation = false,
) {
  const [recent, parks, github] = await Promise.allSettled([
    recentWork(repo, includeAutomation),
    decisions(repo),
    admin ? githubWork(repo) : undefined,
  ]);
  const warnings: string[] = [];
  const native = new Map<string, ItemView>();
  if (parks.status === 'fulfilled') {
    for (const item of parks.value) native.set(item.id, item);
  } else warnings.push('Some questions could not be loaded.');
  if (recent.status === 'fulfilled') {
    for (const item of recent.value.items) {
      // A parked run can be waiting on an event. Only the decision projection
      // establishes that a person is needed.
      if (item.state !== 'parked' || native.has(item.id))
        native.set(item.id, item);
    }
    if (recent.value.stoppedOn)
      warnings.push('Some older work could not be loaded.');
  } else warnings.push('Recent work could not be loaded.');
  if (github.status === 'rejected' || github.value?.partial)
    warnings.push('GitHub activity may be incomplete.');
  return {
    automation:
      recent.status === 'fulfilled' ? recent.value.automation : undefined,
    native: [...native.values()],
    github: github.status === 'fulfilled' ? (github.value?.items ?? []) : [],
    warnings,
  };
}
