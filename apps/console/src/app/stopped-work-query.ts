import type { TaskListCursor } from '@agent-lcars/orchestrator';
import {
  isAutomatedWork,
  isInternalWork,
  workRepository,
} from '@agent-lcars/work';
import type { WorkSummary } from '@agent-lcars/work/derive';

import { matchesFind } from './run-view-filters';
import { workListHref, type WorkListParams } from './work/work-list-query';

/** The store cursor is a timestamp plus a tie-breaking task key. */
export function parseStoppedWorkCursor(
  raw?: string,
): TaskListCursor | undefined {
  if (!raw) return undefined;
  if (raw.length > 1024) throw new Error('Stopped work cursor is too long.');
  const cursor: unknown = JSON.parse(raw);
  if (
    typeof cursor !== 'object' ||
    cursor === null ||
    !('taskKey' in cursor) ||
    typeof cursor.taskKey !== 'string' ||
    !cursor.taskKey ||
    !('updatedAt' in cursor) ||
    typeof cursor.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(cursor.updatedAt))
  )
    throw new Error('Invalid stopped work cursor.');
  return { taskKey: cursor.taskKey, updatedAt: cursor.updatedAt };
}

/** The filters Work's Stopped work section applies after its repository
 * scope: agent (the spec's pipeline), find, and Items' developer-work
 * default, which leaves out internal and automated work unless the activity
 * is All work. The Bridge's stopped count applies the same, so its number
 * matches what its link opens. */
export function matchesStoppedWork(
  item: Pick<WorkSummary, 'id' | 'spec' | 'origin'>,
  view: { agent?: string; q?: string; activity?: string },
): boolean {
  return (
    (view.activity === 'all' ||
      !(isInternalWork(item) || isAutomatedWork(item))) &&
    (!view.agent || item.spec.pipeline === view.agent) &&
    matchesFind([item.spec.title, item.id, workRepository(item.spec)], view.q)
  );
}

export const STOPPED_WORK_PANEL_ERROR =
  'Could not load stopped work. Retry or reset the stopped-work page.';

export interface StoppedWorkPage {
  items: WorkSummary[];
  nextCursor?: TaskListCursor;
}

/**
 * Loads one page of stopped work in its own failure boundary so cursor
 * parsing (`parseStoppedWorkCursor`), cursor page reads, and GitHub
 * projection enrichment (`excludeClosed`) degrade only the Stopped work
 * section (and the Bridge's stopped count), never the page around it.
 */
export async function loadStoppedWorkPage(input: {
  rawCursor?: string;
  repo?: string;
  readPage: (cursor?: TaskListCursor) => Promise<StoppedWorkPage>;
  excludeClosed: (items: WorkSummary[]) => Promise<WorkSummary[]>;
  onPanelError?: (error: unknown) => void;
}): Promise<{
  items: WorkSummary[];
  hasMoreTasks: boolean;
  nextCursor?: TaskListCursor;
  panelError?: string;
}> {
  try {
    const cursor = parseStoppedWorkCursor(input.rawCursor);
    const page = await input.readPage(cursor);
    const candidates = page.items.filter(
      (item) =>
        (item.state === 'parked' || item.state === 'failed') &&
        (!input.repo || workRepository(item.spec) === input.repo),
    );
    const items = await input.excludeClosed(candidates);
    return {
      items,
      hasMoreTasks: page.nextCursor !== undefined,
      nextCursor: page.nextCursor,
    };
  } catch (error) {
    input.onPanelError?.(error);
    return {
      items: [],
      hasMoreTasks: false,
      panelError: STOPPED_WORK_PANEL_ERROR,
    };
  }
}

/** `/work` in the same filters, at a stopped-work page (`stoppedCursor`) and
 * with a row previewed (`sel`). */
export function workSectionsHref(
  query: WorkListParams,
  sections: { stoppedCursor?: TaskListCursor | string; sel?: string } = {},
): string {
  const params = new URLSearchParams(workListHref(query).split('?')[1] ?? '');
  const { stoppedCursor, sel } = sections;
  // Either parameter already selects Items. Keep saved preview URLs stable.
  if (stoppedCursor || sel) params.delete('view');
  if (stoppedCursor) {
    params.set(
      'stoppedCursor',
      typeof stoppedCursor === 'string'
        ? stoppedCursor
        : JSON.stringify(stoppedCursor),
    );
  }
  if (sel) params.set('sel', sel);
  return params.size ? `/work?${params}` : '/work';
}
