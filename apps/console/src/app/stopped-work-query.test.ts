import type { WorkSummary } from '@agent-lcars/work/derive';
import { describe, expect, it, vi } from 'vitest';

import {
  loadStoppedWorkPage,
  matchesStoppedWork,
  STOPPED_WORK_PANEL_ERROR,
  workSectionsHref,
} from './stopped-work-query';

const makeStoppedSummary = (overrides: {
  id: string;
  anchor?: WorkSummary['anchor'];
  updatedAt: string;
  pipeline?: WorkSummary['spec']['pipeline'];
  title?: string;
}): WorkSummary => ({
  id: overrides.id,
  anchor: overrides.anchor ?? { workId: overrides.id },
  state: 'parked',
  spec: {
    title: overrides.title ?? `Stopped ${overrides.id}`,
    description: 'Description',
    target: { repo: 'jlapenna/agent-lcars' },
    pipeline: overrides.pipeline ?? 'claude',
  },
  origin: { channel: 'console', principal: 'github:jlapenna' },
  runs: [],
  createdAt: overrides.updatedAt,
  updatedAt: overrides.updatedAt,
});

describe('loadStoppedWorkPage', () => {
  it('keeps a page, and fails only the section on a bad cursor or projection', async () => {
    const githubParked = makeStoppedSummary({
      id: 'jlapenna/agent-lcars#3662',
      anchor: { repo: 'jlapenna/agent-lcars', issue: 3662 },
      updatedAt: '2026-11-26T17:55:00.000Z',
    });
    const nativeParked = makeStoppedSummary({
      id: '01NATIVE000000000000000001',
      updatedAt: '2026-11-26T17:50:00.000Z',
    });
    const page1Cursor = {
      taskKey: 'work:01NATIVE000000000000000001',
      updatedAt: '2026-11-26T17:50:00.000Z',
    };

    // Valid cursor page keeps both GitHub and native stopped items for the panel.
    const readPage = vi.fn(async () => ({
      items: [githubParked, nativeParked],
      nextCursor: page1Cursor,
    }));
    const excludeClosed = vi.fn(async (items: WorkSummary[]) => items);
    const loaded = await loadStoppedWorkPage({
      rawCursor: JSON.stringify(page1Cursor),
      repo: 'jlapenna/agent-lcars',
      readPage,
      excludeClosed,
    });
    expect(readPage).toHaveBeenCalledWith(page1Cursor);
    expect(loaded.panelError).toBeUndefined();
    expect(loaded.items.map((item) => item.id)).toEqual([
      githubParked.id,
      nativeParked.id,
    ]);
    expect(loaded.hasMoreTasks).toBe(true);
    expect(loaded.nextCursor).toEqual(page1Cursor);

    // Invalid cursor fails only the Stopped work panel without reading the store.
    const invalidRead = vi.fn();
    const onPanelError = vi.fn();
    const invalid = await loadStoppedWorkPage({
      rawCursor: '{not-valid-json',
      repo: 'jlapenna/agent-lcars',
      readPage: invalidRead,
      excludeClosed,
      onPanelError,
    });
    expect(invalidRead).not.toHaveBeenCalled();
    expect(onPanelError).toHaveBeenCalledTimes(1);
    expect(invalid.panelError).toBe(STOPPED_WORK_PANEL_ERROR);
    expect(invalid.items).toEqual([]);
    expect(invalid.hasMoreTasks).toBe(false);

    // GitHub projection failure fails only the Stopped work panel.
    const projectionError = new Error('GitHub projection read failed');
    const onProjectionError = vi.fn();
    const projectionFailed = await loadStoppedWorkPage({
      repo: 'jlapenna/agent-lcars',
      readPage,
      excludeClosed: vi.fn(async () => {
        throw projectionError;
      }),
      onPanelError: onProjectionError,
    });
    expect(onProjectionError).toHaveBeenCalledWith(projectionError);
    expect(projectionFailed.panelError).toBe(STOPPED_WORK_PANEL_ERROR);
    expect(projectionFailed.items).toEqual([]);
  });
});

describe('matchesStoppedWork', () => {
  const item = makeStoppedSummary({
    id: '01NATIVE000000000000000001',
    updatedAt: '2026-11-26T17:50:00.000Z',
    title: 'Bound the session listing',
  });
  it('narrows by the spec pipeline and finds by title, id or repository', () => {
    expect(matchesStoppedWork(item, {})).toBe(true);
    expect(matchesStoppedWork(item, { agent: 'codex' })).toBe(false);
    expect(matchesStoppedWork(item, { agent: 'claude', q: 'session' })).toBe(
      true,
    );
    expect(matchesStoppedWork(item, { q: 'agent-lcars' })).toBe(true);
    expect(matchesStoppedWork(item, { q: 'deploy' })).toBe(false);
  });

  it('leaves out internal work unless the activity is All work', () => {
    const summary = {
      ...item,
      spec: { ...item.spec, pipeline: 'inbox-summary' as const },
      origin: {
        channel: 'console' as const,
        principal: 'svc:inbox-summary',
        internal: 'summary' as const,
      },
    };
    const scheduler = {
      channel: 'cron' as const,
      principal: 'svc:job-scheduler',
    };
    // Marked at admission; the title says nothing about it.
    const followUp = {
      ...item,
      origin: { ...scheduler, internal: 'verification' as const },
    };
    for (const hidden of [summary, followUp]) {
      expect(matchesStoppedWork(hidden, {})).toBe(false);
      expect(matchesStoppedWork(hidden, { activity: 'all' })).toBe(true);
    }
    // A developer's scheduled job stays listed.
    const scheduled = {
      ...item,
      spec: { ...item.spec, title: 'skill-evals · jlapenna/agent-lcars' },
      origin: scheduler,
    };
    expect(matchesStoppedWork(scheduled, {})).toBe(true);
    expect(matchesStoppedWork(item, { activity: 'all' })).toBe(true);
  });
});

describe('workSectionsHref', () => {
  it('keeps the Work filters beside the stopped-work page and selection', () => {
    expect(workSectionsHref({})).toBe('/work?view=items');
    const href = workSectionsHref(
      { repo: 'jlapenna/agent-lcars', agent: 'claude' },
      {
        stoppedCursor: {
          taskKey: 'work:01A',
          updatedAt: '2026-11-26T00:00:00Z',
        },
        sel: 'parked:01A',
      },
    );
    const url = new URL(href, 'https://console.example');
    expect(url.pathname).toBe('/work');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      repo: 'jlapenna/agent-lcars',
      agent: 'claude',
      stoppedCursor: JSON.stringify({
        taskKey: 'work:01A',
        updatedAt: '2026-11-26T00:00:00Z',
      }),
      sel: 'parked:01A',
    });
  });
});
