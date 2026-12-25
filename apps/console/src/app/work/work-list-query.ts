import {
  isInternalWork,
  itemStateSchema,
  workIdSchema,
  workRepository,
} from '@agent-lcars/work';
import type { ItemRunView } from '@agent-lcars/work/derive';

import { isFollowUpWork } from '../../lib/factory-work';
import { isEventWork } from './event-work';

export const WORK_PAGE_LIMIT = 200;
export interface WorkListParams {
  state?: string;
  repo?: string;
  principal?: string;
  cursor?: string;
  /** Page-level view filters (not Work API inputs): agent, window, find. */
  agent?: string;
  window?: string;
  q?: string;
  activity?: string;
}

/** Next hands a repeated parameter (`?q=a&q=b`) over as an array. Work's
 * readers take one string per filter, so the first value wins, as the old
 * Bridge read them. */
export function firstParamValues(
  params: Record<string, string | string[] | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      Array.isArray(value) ? value[0] : value,
    ]),
  );
}

export const WORK_WINDOWS = ['1h', '24h', '7d'] as const;
export type WorkWindow = (typeof WORK_WINDOWS)[number];
const WINDOW_MS: Record<WorkWindow, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
};

export interface WorkViewFilters {
  /** Absent hides internal work; `events` and `all` include it. */
  activity?: 'events' | 'all';
  agent?: string;
  window?: WorkWindow;
  q?: string;
}

/** The toolbar's view filters, as the mockup draws them: agent, activity
 * window and free-text find. Like the API filters they apply to each store
 * page read; work-list-scan.ts reads on past pages they empty. Unknown
 * values are ignored rather than rejected. */
export function parseWorkViewFilters(params: WorkListParams): WorkViewFilters {
  const agent = params.agent?.trim() || undefined;
  const window = (WORK_WINDOWS as readonly string[]).includes(
    params.window ?? '',
  )
    ? (params.window as WorkWindow)
    : undefined;
  const q = params.q?.trim().slice(0, 128) || undefined;
  return {
    agent,
    window,
    q,
    ...(params.activity === 'events' || params.activity === 'all'
      ? { activity: params.activity }
      : {}),
  };
}

/** LCARS's built-in maintenance, which lists leave out by default
 * (docs/console-information-architecture.md, "Internal work"): summaries,
 * issue triage and the follow-ups it starts by itself. Scheduled jobs and
 * anything a developer started are never internal. */
export function isInternalItem(item: {
  origin: { principal: string; channel: string };
  spec: { title: string; pipeline: string };
}): boolean {
  return isInternalWork(item) || isFollowUpWork(item);
}

/** True when a filter narrows the view. All work only stops hiding internal
 * work, so it narrows nothing. */
export function narrowsWorkView(filters: WorkViewFilters): boolean {
  return Boolean(
    filters.activity === 'events' ||
    filters.agent ||
    filters.window ||
    filters.q,
  );
}

/** The view's row test, counting the internal work it left out: items that
 * pass every other filter and are hidden only because no activity asked for
 * them. */
export function workViewMatcher(filters: WorkViewFilters, now: number) {
  let hiddenInternal = 0;
  return {
    matches(
      item: Parameters<typeof matchesWorkView>[0] & {
        origin: { channel: string };
      },
    ): boolean {
      if (!matchesWorkView(item, filters, now)) return false;
      if (filters.activity !== undefined || !isInternalItem(item)) return true;
      hiddenInternal += 1;
      return false;
    },
    get hiddenInternal() {
      return hiddenInternal;
    },
  };
}

export function matchesWorkView(
  item: {
    id: string;
    updatedAt: string;
    spec: { title: string; pipeline: string; target?: { repo: string } };
    origin: { principal: string };
    runs: readonly Pick<ItemRunView, 'pipeline' | 'sourceRevision'>[];
  },
  filters: WorkViewFilters,
  now: number,
): boolean {
  if (filters.activity === 'events' && !isEventWork(item)) return false;
  if (
    filters.agent &&
    item.spec.pipeline !== filters.agent &&
    !item.runs.some((run) => run.pipeline === filters.agent)
  ) {
    return false;
  }
  if (
    filters.window &&
    now - Date.parse(item.updatedAt) > WINDOW_MS[filters.window]
  ) {
    return false;
  }
  if (filters.q) {
    const needle = filters.q.toLowerCase();
    const haystack = [
      item.id,
      item.spec.title,
      workRepository(item.spec),
      item.origin.principal,
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

/** The Work API's list input; view-only filters are excluded. */
export function parseWorkListQuery(params: WorkListParams) {
  const state = params.state ? itemStateSchema.parse(params.state) : undefined;
  const cursor = params.cursor ? workIdSchema.parse(params.cursor) : undefined;
  const repo = params.repo?.trim() || undefined;
  const principal = params.principal?.trim() || undefined;
  if ((repo?.length ?? 0) > 256 || (principal?.length ?? 0) > 128) {
    throw new Error('Work filter exceeds its permitted length.');
  }
  return { state, repo, principal, cursor, limit: WORK_PAGE_LIMIT };
}

export function workListHref(params: WorkListParams): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  if (![...query.keys()].some((key) => key !== 'repo'))
    query.set('view', 'items');
  return `/work${query.size ? `?${query}` : ''}`;
}
