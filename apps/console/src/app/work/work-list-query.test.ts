import { describe, expect, it } from 'vitest';

import type { Delivery } from '../../lib/factory';
import {
  correctionSpec,
  investigationSpec,
  verificationSpec,
} from '../../lib/factory-work';
import { regressionSpec } from '../../lib/regression';
import type { JobOccurrence } from '../../lib/repository-job-store';
import {
  firstParamValues,
  isInternalItem,
  matchesWorkView,
  narrowsWorkView,
  parseWorkListQuery,
  parseWorkViewFilters,
  workViewMatcher,
} from './work-list-query';

const now = Date.parse('2026-10-13T12:00:00Z');
const item = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  updatedAt: '2026-10-13T11:30:00Z',
  spec: {
    title: 'Add healthz',
    pipeline: 'claude',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'user:jlapenna', channel: 'console' },
  runs: [{ pipeline: 'codex' }],
};

describe('firstParamValues', () => {
  it('keeps the first of a repeated parameter, so no reader gets an array', () => {
    const query = firstParamValues({
      q: ['a', 'b'],
      state: ['parked', 'done'],
      repo: 'octo/app',
      sel: undefined,
    });
    expect(query).toEqual({
      q: 'a',
      state: 'parked',
      repo: 'octo/app',
      sel: undefined,
    });
    // The readers that threw on an array now read a string.
    expect(() => parseWorkViewFilters(query)).not.toThrow();
    expect(parseWorkViewFilters(query).q).toBe('a');
  });
});

describe('Work view filters', () => {
  it('filters source-driven work without mistaking ordinary coding for an event', () => {
    const filters = parseWorkViewFilters({ activity: 'events' });
    expect(matchesWorkView(item, filters, now)).toBe(false);
    expect(
      matchesWorkView(
        {
          ...item,
          runs: [
            {
              pipeline: 'opencode',
              sourceRevision: {
                key: 'revision',
                input: { operation: 'fleet-triage:v1' },
              },
            },
          ],
        },
        filters,
        now,
      ),
    ).toBe(true);
    expect(
      matchesWorkView(
        {
          ...item,
          runs: [
            {
              pipeline: 'inbox-summary',
              sourceRevision: { key: 'revision', input: { context: '{}' } },
            },
          ],
        },
        filters,
        now,
      ),
    ).toBe(true);
    expect(parseWorkListQuery({ activity: 'events' })).not.toHaveProperty(
      'activity',
    );
  });

  it('keeps view filters out of the Work API input', () => {
    const input = parseWorkListQuery({
      repo: 'a/b',
      agent: 'codex',
      q: 'x',
      window: '1h',
    });
    expect(input).toEqual({
      state: undefined,
      repo: 'a/b',
      principal: undefined,
      cursor: undefined,
      limit: 200,
    });
  });

  it('ignores unknown windows rather than rejecting the page', () => {
    expect(parseWorkViewFilters({ window: '90d' }).window).toBeUndefined();
    expect(parseWorkViewFilters({ window: '24h' }).window).toBe('24h');
  });

  it('matches agent by requested or attempted pipeline, window and text', () => {
    expect(matchesWorkView(item, { agent: 'claude' }, now)).toBe(true);
    expect(matchesWorkView(item, { agent: 'codex' }, now)).toBe(true);
    expect(matchesWorkView(item, { agent: 'opencode' }, now)).toBe(false);
    expect(matchesWorkView(item, { window: '1h' }, now)).toBe(true);
    expect(
      matchesWorkView(
        { ...item, updatedAt: '2026-10-13T10:00:00Z' },
        { window: '1h' },
        now,
      ),
    ).toBe(false);
    expect(matchesWorkView(item, { q: 'HEALTHZ' }, now)).toBe(true);
    expect(matchesWorkView(item, { q: 'agent-lcars' }, now)).toBe(true);
    expect(matchesWorkView(item, { q: 'nope' }, now)).toBe(false);
  });
});

describe('internal work', () => {
  const summary = {
    ...item,
    spec: {
      title: 'Inbox summary: Verify PR #7532',
      pipeline: 'inbox-summary',
    },
    origin: { principal: 'svc:inbox-summary', channel: 'console' },
    runs: [
      {
        pipeline: 'inbox-summary',
        sourceRevision: { key: 'revision', input: { context: '{}' } },
      },
    ],
  };
  const triage = {
    ...item,
    origin: { principal: 'svc:fleet-triage', channel: 'github' },
  };
  const scheduler = { principal: 'svc:job-scheduler', channel: 'cron' };
  const followUps = [
    verificationSpec({ repo: 'octo/app', number: 7579 } as Delivery),
    correctionSpec({ repo: 'octo/app', number: 7579 } as Delivery),
    regressionSpec('octo/app', 7579, 'abc'),
    investigationSpec(
      {
        definition: { repository: 'octo/app' },
        profile: {},
        workId: item.id,
      } as JobOccurrence,
      'other',
    ),
  ].map((spec) => ({ ...item, spec, origin: scheduler }));
  // What a developer defined or started, however it is scheduled or named.
  const developer = [
    item,
    {
      ...item,
      spec: { ...item.spec, title: 'hindsight-dream · octo/app' },
      origin: scheduler,
    },
    {
      ...item,
      spec: { ...item.spec, pipeline: 'goose' },
      origin: { principal: 'user:jlapenna', channel: 'api' },
    },
    {
      ...item,
      spec: { ...item.spec, title: 'Nightly audit' },
      origin: { principal: 'cron:01J5Z3K9QX8F0N2B4V6C8D1E3G', channel: 'cron' },
    },
    { ...item, spec: { ...item.spec, title: 'Verify PR #12' } },
  ];

  it('is the built-in maintenance: summaries, triage and every follow-up', () => {
    expect(followUps).toHaveLength(4);
    expect(
      [summary, triage, ...followUps].filter((row) => !isInternalItem(row)),
    ).toEqual([]);
  });

  it('never includes scheduled jobs, schedules or work a person started', () => {
    expect(developer.filter(isInternalItem)).toEqual([]);
  });

  it('is hidden and counted until an activity asks for it', () => {
    const view = workViewMatcher(parseWorkViewFilters({}), now);
    expect(
      [summary, triage, ...followUps, ...developer].map((row) =>
        view.matches(row),
      ),
    ).toEqual([
      ...Array.from({ length: 6 }, () => false),
      ...developer.map(() => true),
    ]);
    expect(view.hiddenInternal).toBe(6);
  });

  it('is listed under All work, and under Event-driven work when it matches', () => {
    const all = workViewMatcher(parseWorkViewFilters({ activity: 'all' }), now);
    expect(
      [summary, triage, ...followUps].every((row) => all.matches(row)),
    ).toBe(true);
    const events = workViewMatcher(
      parseWorkViewFilters({ activity: 'events' }),
      now,
    );
    expect(events.matches(summary)).toBe(true);
    // A follow-up has no source revision, so it is not event-driven.
    expect(events.matches(followUps[0])).toBe(false);
    expect(all.hiddenInternal + events.hiddenInternal).toBe(0);
  });

  it('counts only the hidden items the other filters would have listed', () => {
    const view = workViewMatcher(parseWorkViewFilters({ q: 'healthz' }), now);
    expect(view.matches(summary)).toBe(false);
    expect(view.matches(followUps[0])).toBe(false);
    expect(view.matches(triage)).toBe(false);
    expect(view.hiddenInternal).toBe(1);
  });

  it('treats All work as no narrowing, and an unknown activity as the default', () => {
    expect(narrowsWorkView(parseWorkViewFilters({ activity: 'all' }))).toBe(
      false,
    );
    expect(narrowsWorkView(parseWorkViewFilters({ activity: 'events' }))).toBe(
      true,
    );
    expect(
      parseWorkViewFilters({ activity: 'other' }).activity,
    ).toBeUndefined();
  });
});
