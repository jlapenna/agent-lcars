import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import { describe, expect, it, vi } from 'vitest';

import type { RunTimeline } from '../lib/run-history';
import {
  bridgeDestinationReadouts,
  type BridgeDestinationReadoutsInput,
  bridgeWorkSummary,
  dayOfHours,
  dispatchFigures,
  finishedRunsLastDay,
  loadBridgeAdmittedWork,
  spendTodayReadout,
  WORK_SUMMARY_UNAVAILABLE_ERROR,
} from './bridge-readouts';

const liveRuns = [
  { pipeline: 'claude', status: 'running', elapsedSeconds: 600 },
  { pipeline: 'claude', status: 'running', elapsedSeconds: 60 },
  { pipeline: 'codex', status: 'running', elapsedSeconds: 60 },
  { pipeline: 'codex', status: 'queued', elapsedSeconds: 1_080 },
  {
    pipeline: 'codex',
    status: 'queued',
    elapsedSeconds: 30,
    queue: { state: 'claimed' },
  },
] as Parameters<typeof dispatchFigures>[0]['liveRuns'];

describe('dispatchFigures', () => {
  const now = Date.parse('2026-10-14T12:00:00Z');
  const timeline = (owner: string): RunTimeline => ({
    repo: { owner, name: 'repo' },
    createdAt: new Date(now - 5 * 60_000).toISOString(),
    transitions: [],
    state: 'pending',
    updatedAt: new Date(now - 5 * 60_000).toISOString(),
  });

  it('counts queue depth with claimed runs and the oldest wait, and agents running by agent', () => {
    const figures = dispatchFigures({
      liveRuns,
      liveRunsAvailable: true,
      cliSessions: [],
      historyApplies: true,
      now,
    });
    expect(figures.queueDepth).toEqual({
      count: 2,
      claimed: 1,
      oldestSeconds: 1_080,
    });
    expect(figures.runningRuns).toBe(3);
    expect(figures.agentsRunning).toEqual({
      count: 3,
      cliSessions: 0,
      byAgent: 'claude 2 · codex 1',
    });
    // No run history was read: unavailable, not a flat line.
    expect(figures.history).toBeUndefined();
  });

  it('includes local processes without counting ended, stale or duplicate sessions', () => {
    const sessions = [
      ...Array.from({ length: 9 }, (_, index) => ({
        sessionId: `local-${index}`,
        agent: 'codex' as const,
        liveness: index === 0 ? ('idle' as const) : ('live' as const),
      })),
      {
        sessionId: 'ended',
        agent: 'codex' as const,
        liveness: 'ended' as const,
      },
      {
        sessionId: 'stale',
        agent: 'codex' as const,
        liveness: 'stale' as const,
      },
    ];
    const figures = dispatchFigures({
      liveRuns,
      liveRunsAvailable: true,
      cliSessions: [...sessions, sessions[0]!],
      historyApplies: true,
    });
    expect(figures.agentsRunning).toEqual({
      count: 12,
      cliSessions: 9,
      byAgent: 'claude 2 · codex 10',
    });
    expect(figures.queueDepth?.count).toBe(2);
  });

  it('never turns failed reads into zeros', () => {
    expect(
      dispatchFigures({
        liveRuns: [],
        liveRunsAvailable: false,
        cliSessions: [],
        runHistory: [timeline('a')],
        historyApplies: true,
        now,
      }),
    ).toEqual({});
    const noCli = dispatchFigures({
      liveRuns,
      liveRunsAvailable: true,
      historyApplies: true,
    });
    expect(noCli.agentsRunning).toBeUndefined();
    expect(noCli.queueDepth?.count).toBe(2);
    // The running runs were read even though the CLI sessions were not.
    expect(noCli.runningRuns).toBe(3);
    expect(
      dispatchFigures({
        liveRuns: [],
        liveRunsAvailable: true,
        historyApplies: true,
      }).queueDepth,
    ).toEqual({ count: 0, claimed: 0 });
  });

  it('narrows the run history to the repository scope', () => {
    const figures = dispatchFigures({
      liveRuns: [],
      liveRunsAvailable: true,
      cliSessions: [],
      runHistory: [timeline('a'), timeline('b')],
      repo: 'a/repo',
      historyApplies: true,
      now,
    });
    expect(figures.history?.queued.at(-1)).toBe(1);
    expect(figures.history?.queued[0]).toBe(0);
    expect(figures.history?.running.at(-1)).toBe(0);
  });

  it('draws no history under a filter the history does not keep', () => {
    expect(
      dispatchFigures({
        liveRuns: [],
        liveRunsAvailable: true,
        cliSessions: [],
        runHistory: [timeline('a')],
        historyApplies: false,
        now,
      }).history,
    ).toBeUndefined();
  });
});

describe('spendTodayReadout', () => {
  const archive = (partial: boolean, byHour?: number[]) =>
    ({
      spend: { coverageLimited: partial },
      spendByRepository: {
        todayUsd: 38.42,
        todayEstimated: false,
        ...(byHour ? { todayByHourUsd: byHour } : {}),
      },
    }) as unknown as Parameters<typeof spendTodayReadout>[0];

  it('reports known spend since midnight without a daily budget share', () => {
    expect(spendTodayReadout(archive(false))).toMatchObject({
      id: 'spend',
      label: 'Spend today',
      value: '$38.42',
      // The cost budget is window-scoped, so today is never shown as a share.
      detail: 'since 00:00 UTC · no daily budget',
    });
  });

  it('marks spend with incomplete archive coverage as a lower bound', () => {
    const readout = spendTodayReadout(archive(true, [1, 0, 2]));
    expect(readout).toMatchObject({
      value: '$38.42+',
      detail: 'partial: session archive coverage incomplete',
    });
    expect(readout.spark).toEqual({
      label: 'Spend per hour today, by last activity (lower bound)',
      // 24 slots ending at the current hour; those before midnight empty.
      values: [...Array.from({ length: 21 }, () => undefined), 1, 0, 2],
    });
  });

  it('never turns a failed read into zero', () => {
    const readout = spendTodayReadout(undefined);
    expect(readout.value).toBe('—');
    expect(readout.detail).toBe('unavailable');
    expect(readout.spark?.values).toBeUndefined();
  });
});

describe('dayOfHours', () => {
  it('keeps a day of hourly slots so early hours draw as bars, not a block', () => {
    const values = dayOfHours([1.5]);
    expect(values).toHaveLength(24);
    expect(values?.slice(0, 23).every((v) => v === undefined)).toBe(true);
    expect(values?.at(-1)).toBe(1.5);
    expect(dayOfHours(undefined)).toBeUndefined();
    expect(dayOfHours(Array.from({ length: 24 }, () => 1))).toHaveLength(24);
  });
});

describe('bridgeDestinationReadouts', () => {
  const healthyDestinations: BridgeDestinationReadoutsInput = {
    runnerCount: '16 / 21',
    shuttlebayHref: '/shuttlebay?repo=jlapenna%2Fagent-lcars&agent=claude',
    inboxHref: '/inbox?repo=jlapenna%2Fagent-lcars',
    decisionCount: 2,
    inboxAvailable: true,
    costsHref: '/costs?repo=jlapenna%2Fagent-lcars',
    spend: { todayUsd: 24.6, todayEstimated: false },
    workHref: '/work?repo=jlapenna%2Fagent-lcars',
    work: {
      authorized: true,
      admittedCount: 1,
      hasMoreAdmitted: false,
      stopped: { count: 3, hasMore: false },
    },
    sessionsHref: '/sessions?repo=jlapenna%2Fagent-lcars',
    finishedRuns: { count: 14, partial: false },
    agents: { working: 2, waiting: 1, cooling: 0, total: 4 },
    reviews: { remaining: 6, limit: 10, state: 'available' },
    schedules: {
      enabled: 3,
      total: 5,
      partial: false,
      nextDueAt: '2026-12-21T17:30:00.000Z',
    },
    jobs: { registered: 4, enabled: 3, sourceIssues: 1 },
    issueSources: { githubRepos: 6, linearTeams: 1 },
  };

  it('shows no Inbox figure when a decision source could not be read', () => {
    expect(
      bridgeDestinationReadouts({
        ...healthyDestinations,
        decisionCount: 0,
        inboxAvailable: false,
      }).find((r) => r.id === 'inbox'),
    ).toMatchObject({
      value: '—',
      detail: 'Some decisions could not be read',
    });
  });

  it('links every other destination with its count', () => {
    const readouts = bridgeDestinationReadouts(healthyDestinations);
    expect(readouts.map((r) => r.id)).toEqual([
      'shuttlebay',
      'agents',
      'reviews',
      'inbox',
      'sessions',
      'work',
      'schedules',
      'jobs',
      'issue-sources',
      'costs',
    ]);
    expect(readouts[4]).toEqual({
      id: 'sessions',
      label: 'Sessions',
      href: '/sessions?repo=jlapenna%2Fagent-lcars',
      value: '14',
      detail: 'Runs finished · 24h',
    });
    expect(readouts[5]).toEqual({
      id: 'work',
      label: 'Work',
      href: '/work?repo=jlapenna%2Fagent-lcars',
      value: 1,
      detail: 'Admitted queue · 3 stopped',
    });
  });

  it('counts agents working, fleet-wide, linking Agents', () => {
    expect(
      bridgeDestinationReadouts(healthyDestinations).find(
        (r) => r.id === 'agents',
      ),
    ).toEqual({
      id: 'agents',
      label: 'Agents',
      href: '/agents',
      value: '2 / 4',
      detail: 'Agents working · 1 waiting for a runner',
    });
    expect(
      bridgeDestinationReadouts({
        ...healthyDestinations,
        agents: undefined,
      }).find((r) => r.id === 'agents'),
    ).toMatchObject({ value: '—', detail: 'Agent state unavailable' });
  });

  it('summarises the review budget, linking Settings', () => {
    const reviews = (budget: BridgeDestinationReadoutsInput['reviews']) =>
      bridgeDestinationReadouts({
        ...healthyDestinations,
        reviews: budget,
      }).find((r) => r.id === 'reviews');
    expect(reviews(healthyDestinations.reviews)).toEqual({
      id: 'reviews',
      label: 'Reviews',
      href: '/settings',
      value: '6 / 10',
      detail: 'Review rounds left this UTC hour',
    });
    expect(reviews({ remaining: 0, limit: 10, state: 'spent' })).toMatchObject({
      value: '0 / 10',
      detail: 'Review budget spent until the next UTC hour',
    });
    expect(
      reviews({ remaining: 1, limit: 1, state: 'limit-too-low' }),
    ).toMatchObject({
      value: '1 / 1',
      detail: 'Review limit too low to fund a review',
    });
  });

  it("summarises Work's sub-pages: schedules, jobs and issue sources", () => {
    const find = (input: Partial<BridgeDestinationReadoutsInput>, id: string) =>
      bridgeDestinationReadouts({ ...healthyDestinations, ...input }).find(
        (r) => r.id === id,
      );
    expect(find({}, 'schedules')).toEqual({
      id: 'schedules',
      label: 'Schedules',
      href: '/work/schedules',
      value: '3',
      detail: 'Enabled · 5 in all · next 17:30 UTC',
    });
    expect(
      find(
        { schedules: { enabled: 200, total: 200, partial: true } },
        'schedules',
      ),
    ).toMatchObject({ value: '200+', detail: 'Enabled · 200+ in all' });
    expect(find({ schedules: 'unauthorized' }, 'schedules')).toMatchObject({
      value: '—',
      detail: 'Work grant required',
    });
    expect(find({ schedules: undefined }, 'schedules')).toMatchObject({
      value: '—',
      detail: 'Schedules unavailable',
    });
    expect(find({}, 'jobs')).toEqual({
      id: 'jobs',
      label: 'Jobs',
      href: '/work/jobs',
      value: 4,
      detail: 'Registered · 3 enabled · 1 source issue',
    });
    expect(find({ jobs: 'unauthorized' }, 'jobs')).toMatchObject({
      value: '—',
      detail: 'Goose operator grant required',
    });
    expect(find({ jobs: undefined }, 'jobs')).toMatchObject({
      value: '—',
      detail: 'Job registry unavailable',
    });
    expect(find({}, 'issue-sources')).toEqual({
      id: 'issue-sources',
      label: 'Issue sources',
      href: '/work/issues',
      value: 7,
      detail: 'GitHub 6 repos · Linear 1 team',
    });
    expect(
      find(
        { issueSources: { githubRepos: 1, linearTeams: 0 } },
        'issue-sources',
      )?.detail,
    ).toBe('GitHub 1 repo');
  });

  it('counts agents cooling down, and says when cooldowns are unread', () => {
    const agentsDetail = (cooling?: number) =>
      bridgeDestinationReadouts({
        ...healthyDestinations,
        agents: { working: 1, waiting: 0, cooling, total: 4 },
      }).find((r) => r.id === 'agents')?.detail;
    expect(agentsDetail(2)).toBe(
      'Agents working · 0 waiting for a runner · 2 cooling down',
    );
    expect(agentsDetail(undefined)).toBe(
      'Agents working · 0 waiting for a runner · cooldowns unavailable',
    );
  });

  it("counts ARC runners running a job, named as such, linking Shuttlebay in the Bridge's scope", () => {
    expect(bridgeDestinationReadouts(healthyDestinations)[0]).toEqual({
      id: 'shuttlebay',
      label: 'Shuttlebay',
      // Repository and agent carry over, so its lanes and token rate are in
      // the same scope one click away.
      href: '/shuttlebay?repo=jlapenna%2Fagent-lcars&agent=claude',
      value: '16 / 21',
      detail: 'ARC runners running a job · fleet-wide',
    });
    expect(
      bridgeDestinationReadouts({
        ...healthyDestinations,
        runnerCount: undefined,
      })[0],
    ).toMatchObject({ value: '—', detail: 'Runner status unavailable' });
    expect(
      bridgeDestinationReadouts({
        ...healthyDestinations,
        runnerStatus: 'status line',
      })[0],
    ).toMatchObject({ value: '16 / 21', detail: 'status line' });
  });

  it('shows unavailable finished runs and stopped work instead of zero', () => {
    const readouts = bridgeDestinationReadouts({
      ...healthyDestinations,
      finishedRuns: undefined,
      work: { ...healthyDestinations.work, stopped: undefined },
    });
    expect(readouts[4]).toMatchObject({
      value: '—',
      detail: 'Finished runs unavailable',
    });
    expect(readouts[5]).toMatchObject({
      detail: 'Admitted queue · stopped work unavailable',
    });
  });

  it('marks a full page of admitted work as a lower bound', () => {
    const readouts = bridgeDestinationReadouts({
      ...healthyDestinations,
      work: {
        authorized: true,
        admittedCount: 200,
        hasMoreAdmitted: true,
        stopped: { count: 3, hasMore: false },
      },
    });
    expect(readouts[5]).toMatchObject({
      value: '200+',
      detail: 'Admitted queue · 3 stopped',
    });
  });

  it('shows unavailable instead of zero when work is unauthorized or failed', () => {
    const unauthorized = bridgeDestinationReadouts({
      ...healthyDestinations,
      work: {
        authorized: false,
        admittedCount: 0,
        hasMoreAdmitted: false,
      },
    });
    expect(unauthorized[5]).toMatchObject({
      value: '—',
      detail: 'Work grant required',
    });

    const errored = bridgeDestinationReadouts({
      ...healthyDestinations,
      work: {
        authorized: true,
        error: WORK_SUMMARY_UNAVAILABLE_ERROR,
        admittedCount: 0,
        hasMoreAdmitted: false,
      },
    });
    expect(errored[5]).toMatchObject({
      value: '—',
      detail: 'Work summary unavailable',
    });
  });

  const makeAdmittedItem = (overrides: {
    id: string;
    updatedAt: string;
    repo?: string;
    pipeline?: ItemView['spec']['pipeline'];
    title?: string;
    principal?: string;
    state?: ItemView['state'];
    runPipelines?: ItemView['spec']['pipeline'][];
  }): ItemView => ({
    id: overrides.id,
    state: overrides.state ?? 'running',
    spec: {
      title: overrides.title ?? `Admitted ${overrides.id}`,
      description: 'Description',
      target: { repo: overrides.repo ?? 'jlapenna/agent-lcars' },
      pipeline: overrides.pipeline ?? 'claude',
    },
    origin: {
      channel: 'console',
      principal: overrides.principal ?? 'github:jlapenna',
    },
    runs: (overrides.runPipelines ?? []).map((pipeline, index) => ({
      runId: `work:${overrides.id}/r${index + 1}`,
      pipeline,
      state: 'running',
      createdAt: overrides.updatedAt,
      updatedAt: overrides.updatedAt,
    })),
    sessions: [],
    createdAt: overrides.updatedAt,
    updatedAt: overrides.updatedAt,
  });

  const makeStoppedSummary = (overrides: {
    id: string;
    anchor?: WorkSummary['anchor'];
    updatedAt: string;
    repo?: string;
    pipeline?: WorkSummary['spec']['pipeline'];
    title?: string;
    principal?: string;
    state?: WorkSummary['state'];
  }): WorkSummary => ({
    id: overrides.id,
    anchor: overrides.anchor ?? { workId: overrides.id },
    state: overrides.state ?? 'parked',
    spec: {
      title: overrides.title ?? `Stopped ${overrides.id}`,
      description: 'Description',
      target: { repo: overrides.repo ?? 'jlapenna/agent-lcars' },
      pipeline: overrides.pipeline ?? 'claude',
    },
    origin: {
      channel: 'console',
      principal: overrides.principal ?? 'github:jlapenna',
    },
    runs: [],
    createdAt: overrides.updatedAt,
    updatedAt: overrides.updatedAt,
  });

  it('applies the Work destination activity window, agent, and find filters and ignores non-running items', () => {
    const now = Date.parse('2026-11-26T18:00:00.000Z');
    const items = [
      makeAdmittedItem({
        id: '01RECENT000000000000000001',
        updatedAt: '2026-11-26T17:30:00.000Z', // 30m ago
        pipeline: 'claude',
        title: 'Fresh running item',
        principal: 'github:jlapenna',
      }),
      makeAdmittedItem({
        id: '01STALE0000000000000000002',
        updatedAt: '2026-11-26T16:00:00.000Z', // 2h ago
        pipeline: 'claude',
        title: 'Two-hour-old running item',
        principal: 'github:jlapenna',
      }),
      makeAdmittedItem({
        id: '01RUNMATCH0000000000000003',
        updatedAt: '2026-11-26T17:45:00.000Z', // 15m ago
        pipeline: 'claude',
        runPipelines: ['codex'],
        title: 'Retried on codex',
        principal: 'github:operator-2',
      }),
      makeAdmittedItem({
        id: '01PARKED000000000000000004',
        updatedAt: '2026-11-26T17:50:00.000Z',
        state: 'parked',
        title: 'Parked item excluded from admitted queue',
      }),
    ];

    const windowed = bridgeDestinationReadouts({
      ...healthyDestinations,
      workHref: '/work?repo=jlapenna%2Fagent-lcars&window=1h',
      work: bridgeWorkSummary({
        authorized: true,
        admittedItems: items,
        hasMoreAdmitted: false,
        view: { window: '1h' },
        now,
      }),
    });
    expect(windowed[5]?.value).toBe(2);

    const agentAndFind = bridgeDestinationReadouts({
      ...healthyDestinations,
      workHref:
        '/work?repo=jlapenna%2Fagent-lcars&agent=codex&window=1h&q=operator-2',
      work: bridgeWorkSummary({
        authorized: true,
        admittedItems: items,
        hasMoreAdmitted: false,
        view: { agent: 'codex', window: '1h', q: 'operator-2' },
        now,
      }),
    });
    expect(agentAndFind[5]?.value).toBe(1);
  });

  it('loads admitted native work scoped by repository and reports errors without throwing', async () => {
    const lcarsItem = makeAdmittedItem({
      id: '01LCARS0000000000000000001',
      updatedAt: '2026-11-26T17:55:00.000Z',
      repo: 'jlapenna/agent-lcars',
    });
    const homelabItem = makeAdmittedItem({
      id: '01HOMELAB00000000000000002',
      updatedAt: '2026-11-26T17:50:00.000Z',
      repo: 'jlapenna/homelab',
    });
    const parkedItem = makeAdmittedItem({
      id: '01PARKED000000000000000003',
      updatedAt: '2026-11-26T17:45:00.000Z',
      repo: 'jlapenna/agent-lcars',
      state: 'parked',
    });

    const scoped = await loadBridgeAdmittedWork({
      repo: 'jlapenna/agent-lcars',
      readAdmitted: vi.fn(async () => ({
        items: [lcarsItem, homelabItem, parkedItem],
        hasMore: false,
      })),
    });
    expect(scoped.error).toBeUndefined();
    expect(scoped.hasMoreAdmitted).toBe(false);
    expect(scoped.admittedItems.map((item) => item.id)).toEqual([lcarsItem.id]);

    const failure = new Error('Firestore deadline exceeded');
    const onError = vi.fn();
    const failed = await loadBridgeAdmittedWork({
      repo: 'jlapenna/agent-lcars',
      readAdmitted: vi.fn(async () => {
        throw failure;
      }),
      onError,
    });
    expect(onError).toHaveBeenCalledWith(failure);
    expect(failed.admittedItems).toEqual([]);
    expect(failed.hasMoreAdmitted).toBe(false);
    expect(failed.error).toBe(WORK_SUMMARY_UNAVAILABLE_ERROR);
    expect(
      bridgeDestinationReadouts({
        ...healthyDestinations,
        work: bridgeWorkSummary({
          authorized: true,
          error: failed.error,
          admittedItems: failed.admittedItems,
          hasMoreAdmitted: failed.hasMoreAdmitted,
          view: {},
        }),
      }).find((r) => r.id === 'work'),
    ).toMatchObject({
      value: '—',
      detail: 'Work summary unavailable',
    });
  });

  it('counts stopped work with the agent and find Work applies', () => {
    const work = bridgeWorkSummary({
      authorized: true,
      admittedItems: [],
      hasMoreAdmitted: false,
      stopped: {
        items: [
          makeStoppedSummary({
            id: '01NATIVE000000000000000001',
            updatedAt: '2026-11-26T17:50:00.000Z',
            title: 'Bound the session listing',
          }),
          makeStoppedSummary({
            id: '01NATIVE000000000000000002',
            updatedAt: '2026-11-26T17:40:00.000Z',
            pipeline: 'codex',
          }),
        ],
        hasMore: true,
      },
      view: { agent: 'claude', q: 'session' },
    });
    expect(work.stopped).toEqual({ count: 1, hasMore: true });
    expect(
      bridgeDestinationReadouts({ ...healthyDestinations, work }).find(
        (r) => r.id === 'work',
      ),
    ).toMatchObject({ value: 0, detail: 'Admitted queue · 1+ stopped' });
    expect(
      bridgeWorkSummary({
        authorized: true,
        admittedItems: [],
        hasMoreAdmitted: false,
        view: {},
      }).stopped,
    ).toBeUndefined();
  });
});

describe('finishedRunsLastDay', () => {
  const now = Date.parse('2026-11-26T18:00:00.000Z');
  const runs = [
    { updatedAt: '2026-11-26T17:00:00.000Z' },
    { updatedAt: '2026-11-26T01:00:00.000Z' },
  ];
  it('counts the last day and marks a page that is all recent as a lower bound', () => {
    expect(finishedRunsLastDay(runs, runs, true, now)).toEqual({
      count: 2,
      partial: true,
    });
    expect(finishedRunsLastDay(runs, runs, false, now)).toEqual({
      count: 2,
      partial: false,
    });
    const withOld = [...runs, { updatedAt: '2026-11-24T00:00:00.000Z' }];
    expect(finishedRunsLastDay(withOld, withOld, true, now)).toEqual({
      count: 2,
      partial: false,
    });
  });

  it('decides the bound from the unfiltered page, not the filtered rows', () => {
    const newest = [...runs, { updatedAt: '2026-11-24T00:00:00.000Z' }];
    // A filter that keeps only recent runs: the page still reaches back
    // past 24 hours, so the count is exact.
    expect(finishedRunsLastDay(runs.slice(0, 1), newest, true, now)).toEqual({
      count: 1,
      partial: false,
    });
    // An all-recent unfiltered page with older history stays a lower bound
    // under a filter too.
    expect(finishedRunsLastDay([], runs, true, now)).toEqual({
      count: 0,
      partial: true,
    });
  });
});
