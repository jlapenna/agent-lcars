import 'server-only';

import { logger } from '@agent-lcars/logging';

import type { WorkContext } from '@/lib/work-mint';
import {
  excludeClosedGithubAnchors,
  listWorkSummaries,
} from '@/lib/work-summary';

import { loadStoppedWorkPage } from '../stopped-work-query';

/** Stopped tasks read per page, newest stop first. */
export const STOPPED_WORK_PAGE = 50;

/**
 * One page of stopped (parked or failed) work across every anchor, read from
 * the orchestrator's all-anchor work summary projection by stored
 * `stoppedAt` (#3566) rather than from a GitHub label. GitHub anchors whose
 * issue closed are dropped. The caller has already checked the `work.operator`
 * grant; a failed read degrades only the stopped-work section.
 */
export function readStoppedWork(
  work: Pick<WorkContext, 'runtime'>,
  { repo, rawCursor }: { repo?: string; rawCursor?: string },
) {
  return loadStoppedWorkPage({
    rawCursor,
    repo,
    readPage: (pageCursor) =>
      listWorkSummaries(work.runtime.store, {
        limit: STOPPED_WORK_PAGE,
        cursor: pageCursor,
        sortKey: 'stoppedAt',
      }),
    excludeClosed: (candidates) =>
      excludeClosedGithubAnchors(work.runtime.store, candidates),
    onPanelError: (error) => {
      logger.error('agent-lcars: stopped work unavailable:', error);
    },
  });
}
