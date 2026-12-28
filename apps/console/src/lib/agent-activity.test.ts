import type { Run, Task } from '@agent-lcars/orchestrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_DAY_RUN_LIMIT,
  agentRunFromOrchestrator,
  duplicateLiveGroups,
  fleetFromAutoscalerStatuses,
  getAgentActivity,
  getAgentRunDay,
  getRecentOutcomesPage,
  isRecoverableRun,
  liveByPipeline,
  queueFromLiveRuns,
} from './agent-activity';
import { getAutoscalerStatuses } from './autoscaler-status';
import { createOrchestratorRuntime } from './orchestrator-runtime';

const NOW = Date.parse('2026-08-28T12:00:00.000Z');
const T0 = '2026-08-28T10:00:00.000Z';

const store = {
  listLiveRuns: vi.fn(),
  listRecentRuns: vi.fn(),
  readTask: vi.fn(),
};

vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: vi.fn(),
}));

vi.mock('./autoscaler-status', () => ({
  getAutoscalerStatuses: vi.fn(),
}));

function githubTask(issue = 42): Task {
  return {
    task: { repo: 'octo/example', issue },
    runCount: 1,
    updatedAt: T0,
    work: {
      spec: {
        title: `GitHub task ${issue}`,
        description: 'd',
        pipeline: 'claude',
        target: { repo: 'octo/example' },
      },
    },
  };
}

function nativeTask(): Task {
  return {
    task: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
    runCount: 1,
    updatedAt: T0,
    work: {
      spec: {
        title: 'Native task',
        description: 'd',
        pipeline: 'opencode',
        target: { repo: 'octo/example' },
      },
    },
  };
}

/** Production-shaped internal summary Work: a source key, no target. */
function summaryTask(workId: string): Task {
  return {
    task: { workId },
    runCount: 1,
    updatedAt: T0,
    work: {
      spec: {
        title: 'Inbox summary: laforge: root filesystem at 12% free',
        description: 'd',
        pipeline: 'inbox-summary',
        priority: 'background',
        sourceKey: 'jlapenna/homelab#3152',
      },
    },
  };
}

/** Production-shaped repository job Work: a target and a job occurrence. */
function recipeTask(workId: string): Task {
  return {
    task: { workId },
    runCount: 1,
    updatedAt: T0,
    work: {
      spec: {
        title: 'Weekly frontend maintenance',
        description: 'd',
        pipeline: 'goose',
        priority: 'background',
        target: { repo: 'octo/jobs' },
        jobOccurrence: 'a'.repeat(64),
      },
    },
  };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    runId: 'octo/example#42/r1',
    task: { repo: 'octo/example', issue: 42 },
    state: 'running',
    pipeline: 'claude',
    requestId: 'request-1',
    // The console drops a live run once its recovery deadline passes (see
    // `isRecoverableRun`), so a live fixture's lease is relative to the clock
    // the console actually reads: a fixed date here would age out and quietly
    // stop being an active dispatch.
    leaseExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    events: [{ at: T0, to: 'pending', by: 'request' }],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (createOrchestratorRuntime as ReturnType<typeof vi.fn>).mockReturnValue({
    store,
  });
  (getAutoscalerStatuses as ReturnType<typeof vi.fn>).mockResolvedValue({
    warnings: [],
  });
  store.listLiveRuns.mockResolvedValue([]);
  store.listRecentRuns.mockResolvedValue([]);
  store.readTask.mockResolvedValue(undefined);
});

describe('agentRunFromOrchestrator', () => {
  it('projects GitHub and native anchors from authoritative Task and Run records', () => {
    const github = agentRunFromOrchestrator(run(), githubTask(), NOW);
    const nativeRun = run({
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      task: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
      state: 'pending',
      pipeline: 'opencode',
    });
    const native = agentRunFromOrchestrator(nativeRun, nativeTask(), NOW);

    expect(github).toMatchObject({
      id: 'octo/example#42/r1',
      issueNumber: 42,
      status: 'running',
      displayTitle: '#42: GitHub task 42',
    });
    expect(native).toMatchObject({
      id: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
      status: 'queued',
      url: '/work/01J5Z3K9QX8F0N2B4V6C8D1E3G',
      displayTitle: 'Native task',
    });
  });

  it('projects settled outcomeSummary for GitHub and native runs', () => {
    const github = agentRunFromOrchestrator(
      run({
        state: 'finished',
        result: { ok: false, summary: 'provider-limit' },
      }),
      githubTask(),
      NOW,
    );
    const native = agentRunFromOrchestrator(
      run({
        runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
        task: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
        state: 'finished',
        pipeline: 'opencode',
        result: { ok: false, summary: 'provider-capacity' },
      }),
      nativeTask(),
      NOW,
    );

    expect(github).toMatchObject({
      status: 'completed',
      conclusion: 'failure',
      outcomeSummary: 'provider-limit',
    });
    expect(native).toMatchObject({
      status: 'completed',
      conclusion: 'failure',
      outcomeSummary: 'provider-capacity',
    });
  });
});

describe('agentRunFromOrchestrator stored Work specs', () => {
  beforeEach(() => {
    vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORY', 'octo/console');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const nativeRun = (workId: string, pipeline: string) =>
    run({
      runId: `work:${workId}/r1`,
      task: { workId },
      state: 'finished',
      pipeline,
      result: { ok: true },
    });

  it("projects internal summary work under the console's own repository", () => {
    const workId = '01M69C234QKJ4A51JSNJCXM894';
    expect(
      agentRunFromOrchestrator(
        nativeRun(workId, 'inbox-summary'),
        summaryTask(workId),
        NOW,
      ),
    ).toMatchObject({
      repo: { owner: 'octo', name: 'console' },
      url: `/work/${workId}`,
      displayTitle: 'Inbox summary: laforge: root filesystem at 12% free',
    });
  });

  it('projects repository job work under its declared target', () => {
    const workId = '01M69C232SEVCS1T5P53PYDCJ3';
    expect(
      agentRunFromOrchestrator(
        nativeRun(workId, 'goose'),
        recipeTask(workId),
        NOW,
      ),
    ).toMatchObject({
      repo: { owner: 'octo', name: 'jobs' },
      displayTitle: 'Weekly frontend maintenance',
    });
  });

  it('still rejects a native spec that matches no stored Work shape', () => {
    const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const corrupt = nativeTask();
    delete (corrupt.work as { spec: Record<string, unknown> }).spec['target'];
    expect(
      agentRunFromOrchestrator(nativeRun(workId, 'opencode'), corrupt, NOW),
    ).toBeUndefined();
  });

  it('reports no invalid-metadata warning for summary and job runs', async () => {
    const summaryId = '01M69C234QKJ4A51JSNJCXM894';
    const recipeId = '01M69C232SEVCS1T5P53PYDCJ3';
    // Inside the real-clock history window, so history covers them too.
    const updatedAt = new Date().toISOString();
    store.listRecentRuns.mockResolvedValue([
      { ...nativeRun(summaryId, 'inbox-summary'), updatedAt },
      { ...nativeRun(recipeId, 'goose'), updatedAt },
    ]);
    store.readTask.mockImplementation(async (task: { workId: string }) => ({
      task:
        task.workId === summaryId
          ? summaryTask(summaryId)
          : recipeTask(recipeId),
      revision: 1,
    }));

    const activity = await getAgentActivity();

    expect(activity.warnings).toEqual([]);
    expect(activity.recentRuns.map((entry) => entry.workId)).toEqual([
      summaryId,
      recipeId,
    ]);
    expect(activity.runHistory).toHaveLength(2);
  });
});

describe('isRecoverableRun', () => {
  it("agrees with the store's own expiry cut, deadline exactly included", () => {
    expect(
      isRecoverableRun(
        run({ leaseExpiresAt: '2026-08-28T12:00:00.000Z' }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isRecoverableRun(
        run({ leaseExpiresAt: '2026-08-28T12:00:01.000Z' }),
        NOW,
      ),
    ).toBe(true);
  });

  it('never expires an unclaimed queue wait', () => {
    expect(
      isRecoverableRun(
        run({
          state: 'pending',
          leaseExpiresAt: T0,
          queue: { state: 'queued' },
        }),
        NOW,
      ),
    ).toBe(true);
  });

  it('uses the earlier bootstrap start deadline of a claim that never heartbeated', () => {
    const claim = run({
      state: 'pending',
      leaseExpiresAt: '2026-08-28T13:00:00.000Z',
      queue: { state: 'claimed', claimedAt: T0, startDeadlineAt: T0 },
    });
    expect(isRecoverableRun(claim, NOW)).toBe(false);
    expect(
      isRecoverableRun(
        { ...claim, queue: { state: 'claimed', firstHeartbeatAt: T0 } },
        NOW,
      ),
    ).toBe(true);
  });
});

describe('getAgentActivity', () => {
  it('uses authoritative live and terminal Run records for every anchor while reading capacity once from autoscaler telemetry', async () => {
    const github = githubTask();
    const native = nativeTask();
    const live = run();
    const finished = run({
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      task: native.task,
      state: 'finished',
      pipeline: 'opencode',
      result: { ok: true, summary: 'done' },
      updatedAt: '2026-08-28T11:30:00.000Z',
    });
    store.listLiveRuns.mockResolvedValue([live]);
    store.listRecentRuns.mockResolvedValue([finished]);
    store.readTask.mockImplementation(async (task: Task['task']) =>
      'workId' in task
        ? { task: native, revision: 1 }
        : { task: github, revision: 1 },
    );
    (getAutoscalerStatuses as ReturnType<typeof vi.fn>).mockResolvedValue({
      lanes: [
        {
          schemaVersion: 3,
          kind: 'arc-lane',
          lane: 'lcars-ci',
          registrationUrl: 'https://github.com/octo/example',
          assignedJobs: 1,
          runningJobs: 1,
          pendingJobs: 0,
          registeredRunners: 2,
          idleRunners: 1,
          desiredRunners: 2,
          minRunners: 0,
          maxRunners: 2,
          updatedAt: '2026-08-28T12:00:00.000Z',
        },
      ],
      warnings: [],
    });

    const activity = await getAgentActivity();

    expect(activity.liveRuns.map((entry) => entry.id)).toEqual([live.runId]);
    expect(activity.recentRuns.map((entry) => entry.id)).toEqual([
      finished.runId,
    ]);
    expect(activity.fleet).toEqual({
      online: 2,
      registered: 2,
      busy: 1,
      capacity: 2,
      githubExpiresAt: '2026-08-28T12:03:00.000Z',
    });
    expect(activity.queue).toEqual({ queued: 0, claimed: 0, running: 1 });
    expect(store.listLiveRuns).toHaveBeenCalledTimes(1);
    expect(store.listRecentRuns).toHaveBeenCalledWith(24, undefined);
    expect(store.readTask).toHaveBeenCalledTimes(2);
  });

  it('excludes a live run the reconciler has not swept but can no longer recover, and says so', async () => {
    const github = githubTask();
    const lost = run({
      runId: 'octo/example#42/r1',
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const live = run({ runId: 'octo/example#42/r2' });
    store.listLiveRuns.mockResolvedValue([lost, live]);
    store.readTask.mockResolvedValue({ task: github, revision: 1 });

    const activity = await getAgentActivity();

    // The Bridge's "Active dispatches" panel and the rail's live-run count
    // both read this list, so an unrecoverable run stops being advertised as in-flight.
    expect(activity.liveRuns.map((entry) => entry.id)).toEqual([live.runId]);
    // It still holds its admission slot until the sweep releases it, which is
    // what the store's own admission read and the queue view report.
    expect(activity.queue).toEqual({ queued: 0, claimed: 0, running: 2 });
    expect(activity.warnings).toEqual([
      'A live run is past its recovery deadline, so it is not counted as an active dispatch.',
    ]);
  });

  it('counts a capacity-waiting run as an active dispatch, however long it waits', async () => {
    const github = githubTask();
    const waiting = run({
      runId: 'octo/example#42/r1',
      state: 'pending',
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      queue: { state: 'queued' },
    });
    store.listLiveRuns.mockResolvedValue([waiting]);
    store.readTask.mockResolvedValue({ task: github, revision: 1 });

    const activity = await getAgentActivity();

    expect(activity.liveRuns.map((entry) => entry.id)).toEqual([waiting.runId]);
    expect(activity.warnings).toEqual([]);
  });

  it('leaves a run out of dispatch activity until its start time', async () => {
    const start = (offset: number) =>
      new Date(Date.now() + offset).toISOString();
    const scheduled = (runId: string, startAt: string) =>
      run({ runId, state: 'pending', startAt, queue: { state: 'queued' } });
    const due = scheduled('octo/example#42/r2', start(-60_000));
    store.listLiveRuns.mockResolvedValue([
      scheduled('octo/example#42/r1', start(3_600_000)),
      due,
    ]);
    store.readTask.mockResolvedValue({ task: githubTask(), revision: 1 });

    const activity = await getAgentActivity();

    expect(activity.liveRuns.map((entry) => entry.id)).toEqual([due.runId]);
    // Waiting is counted from the start time, so it is not a stall.
    expect(activity.liveRuns[0]?.elapsedSeconds).toBeLessThan(120);
    expect(activity.queue?.queued).toBe(1);
    expect(activity.warnings).toEqual([]);
  });

  it('keeps one genuine authoritative-data warning when the store read fails', async () => {
    store.listLiveRuns.mockRejectedValue(new Error('unavailable'));
    store.listRecentRuns.mockRejectedValue(new Error('unavailable'));

    const activity = await getAgentActivity();

    expect(activity.liveRuns).toEqual([]);
    expect(activity.recentRuns).toEqual([]);
    expect(activity.queue).toBeUndefined();
    expect(activity.warnings).toEqual([
      'Authoritative live run activity unavailable.',
      'Authoritative recent run activity unavailable.',
    ]);
  });

  it('bounds recent reads and never scans tasks or per-task runs', async () => {
    const native = nativeTask();
    const finished = run({
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      task: native.task,
      state: 'finished',
      pipeline: 'opencode',
      result: { ok: true },
    });
    store.listRecentRuns.mockResolvedValue([finished]);
    store.readTask.mockResolvedValue({ task: native, revision: 1 });

    const activity = await getAgentActivity();

    expect(activity.recentRuns.map((entry) => entry.id)).toEqual([
      finished.runId,
    ]);
    expect(store.listRecentRuns).toHaveBeenCalledWith(24, undefined);
    expect(store.readTask).toHaveBeenCalledTimes(1);
    expect(store).not.toHaveProperty('listTasks');
    expect(store).not.toHaveProperty('listRuns');
  });

  it('reads each bounded recent anchor only once when it has multiple runs', async () => {
    const github = githubTask();
    const newest = run({
      runId: 'octo/example#42/r2',
      state: 'finished',
      result: { ok: true },
      updatedAt: '2026-08-28T11:00:00.000Z',
    });
    const older = run({ state: 'finished', result: { ok: true } });
    store.listRecentRuns.mockResolvedValue([newest, older]);
    store.readTask.mockResolvedValue({ task: github, revision: 1 });

    const activity = await getAgentActivity();

    expect(activity.recentRuns.map((entry) => entry.id)).toEqual([
      newest.runId,
      older.runId,
    ]);
    expect(store.readTask).toHaveBeenCalledTimes(1);
  });
});

describe('fleetFromAutoscalerStatuses', () => {
  it('does not turn a mixed fresh-zero/stale ARC fleet into a zero total', () => {
    const status = {
      lanes: [
        {
          schemaVersion: 3 as const,
          kind: 'arc-lane' as const,
          lane: 'fresh-zero',
          registrationUrl: 'https://github.com/octo/example',
          assignedJobs: 0,
          runningJobs: 0,
          pendingJobs: 0,
          idleRunners: 0,
          registeredRunners: 0,
          desiredRunners: 0,
          minRunners: 0,
          maxRunners: 2,
          updatedAt: T0,
        },
      ],
      queueExecutor: {
        schemaVersion: 2 as const,
        kind: 'queue-executor' as const,
        executor: 'queue' as const,
        ready: true,
        maxConcurrent: 3,
        updatedAt: T0,
      },
      warnings: ['ARC lane status is stale.'],
      lanesIncomplete: true,
    };
    expect(fleetFromAutoscalerStatuses(status)).toEqual({
      directExecutor: {
        ready: true,
        maxConcurrent: 3,
        expiresAt: '2026-08-28T10:03:00.000Z',
      },
    });
    expect(
      fleetFromAutoscalerStatuses({
        ...status,
        warnings: [],
        lanesIncomplete: false,
      }),
    ).toMatchObject({ online: 0, busy: 0 });
  });
  it('reads online/total from the inventory pods when it lists them', () => {
    const lane = (name: string, updatedAt: string) => ({
      schemaVersion: 3 as const,
      kind: 'arc-lane' as const,
      lane: name,
      registrationUrl: 'https://github.com/octo/example',
      assignedJobs: 1,
      runningJobs: 1,
      pendingJobs: 0,
      idleRunners: 1,
      registeredRunners: 2,
      desiredRunners: 2,
      minRunners: 0,
      updatedAt,
    });
    const runner = (name: string, laneName: string, state: string) => ({
      name,
      kind: 'arc' as const,
      lane: laneName,
      state: state as 'busy',
      since: T0,
      requestedCpuMillis: 2000,
      requestedMemoryBytes: 1,
    });
    const lanes = [lane('ci', T0), lane('e2e', '2026-08-28T10:01:00.000Z')];
    const withoutRows = fleetFromAutoscalerStatuses({ warnings: [], lanes });
    // No maximum on either lane and no rows: the bare count, no denominator.
    expect(withoutRows).toMatchObject({ online: 4, busy: 2 });
    expect(withoutRows.capacity).toBeUndefined();
    expect(
      fleetFromAutoscalerStatuses({
        warnings: [],
        lanes,
        hostInventory: {
          hosts: [],
          runners: [
            runner('a', 'ci', 'busy'),
            runner('b', 'ci', 'idle'),
            runner('c', 'e2e', 'busy'),
            runner('d', 'e2e', 'offline'),
            { ...runner('e', 'direct', 'busy'), kind: 'direct' as const },
          ],
          runnerJobsKnown: true,
          updatedAt: '2026-08-28T09:59:00.000Z',
        },
      }),
    ).toMatchObject({
      online: 3,
      capacity: 4,
      registered: 4,
      busy: 2,
      // The older inventory snapshot expires the figures first.
      githubExpiresAt: '2026-08-28T10:02:00.000Z',
    });
  });

  it('keeps absent ARC capacity unknown and direct executor health separate', () => {
    expect(fleetFromAutoscalerStatuses({ warnings: [] })).toEqual({});
    expect(
      fleetFromAutoscalerStatuses({
        warnings: [],
        queueExecutor: {
          schemaVersion: 2,
          kind: 'queue-executor',
          executor: 'queue',
          ready: true,
          activeRuns: 20,
          maxConcurrent: 3,
          updatedAt: T0,
        },
      }),
    ).toEqual({
      directExecutor: {
        ready: true,
        maxConcurrent: 3,
        expiresAt: '2026-08-28T10:03:00.000Z',
      },
    });
  });
});

describe('queueFromLiveRuns', () => {
  it('derives queue, claimed, and running lifecycle counts from Run state rather than runner capacity', () => {
    expect(
      queueFromLiveRuns([
        run({ state: 'pending' }),
        run({
          runId: 'octo/example#42/r2',
          state: 'pending',
          queue: { state: 'claimed' },
        }),
        run({ runId: 'octo/example#42/r3', state: 'running' }),
      ]),
    ).toEqual({ queued: 1, claimed: 1, running: 1 });
  });
});

describe('duplicateLiveGroups', () => {
  it('groups by the caller-supplied pipeline key, keeping only groups with more than one live member', () => {
    const items = [
      { id: 'a', kind: 'x', live: true },
      { id: 'b', kind: 'x', live: true },
      { id: 'c', kind: 'y', live: true },
      { id: 'd', kind: 'x', live: false },
    ];
    const groups = duplicateLiveGroups(items, {
      isLive: (item) => item.live,
      pipeline: (item) => item.kind,
    });
    expect(Array.from(groups.entries())).toEqual([['x', [items[0], items[1]]]]);
  });

  it('drops a pipeline entirely once filtering-by-liveness leaves it with a single member', () => {
    const items = [
      { id: 'a', kind: 'x', live: true },
      { id: 'b', kind: 'x', live: false },
    ];
    const groups = duplicateLiveGroups(items, {
      isLive: (item) => item.live,
      pipeline: (item) => item.kind,
    });
    expect(groups.size).toBe(0);
  });
});

describe('getAgentActivity run history', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const minutesAgo = (minutes: number) =>
    new Date(NOW - minutes * 60_000).toISOString();

  it('keeps every run live in the last 30 minutes under its repository', async () => {
    const native = nativeTask();
    const live = run({ updatedAt: minutesAgo(1) });
    const endedInside = run({
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      task: native.task,
      state: 'finished',
      result: { ok: true },
      updatedAt: minutesAgo(10),
    });
    const endedBefore = run({
      runId: 'octo/example#7/r1',
      task: { repo: 'octo/example', issue: 7 },
      state: 'finished',
      result: { ok: true },
      updatedAt: minutesAgo(45),
    });
    store.listLiveRuns.mockResolvedValue([live]);
    store.listRecentRuns.mockResolvedValue([endedInside, endedBefore]);
    store.readTask.mockImplementation(async (task: Task['task']) =>
      'workId' in task
        ? { task: native, revision: 1 }
        : { task: githubTask(task.issue), revision: 1 },
    );

    const activity = await getAgentActivity();

    expect(
      activity.runHistory?.map((timeline) => [
        timeline.repo,
        timeline.state,
        timeline.updatedAt,
      ]),
    ).toEqual([
      [{ owner: 'octo', name: 'example' }, 'running', minutesAgo(1)],
      [{ owner: 'octo', name: 'example' }, 'finished', minutesAgo(10)],
    ]);
  });

  it('pages the feed back past 30 minutes when more than one page ran since', async () => {
    const finished = (issue: number, minutes: number) =>
      run({
        runId: `octo/example#${issue}/r1`,
        task: { repo: 'octo/example', issue },
        state: 'finished',
        result: { ok: true },
        updatedAt: minutesAgo(minutes),
      });
    // The first page is the outcome feed's size; later pages are larger.
    const firstPage = Array.from({ length: 24 }, (_, i) => finished(i + 1, 5));
    const secondPage = [finished(101, 20), finished(102, 45)];
    store.listRecentRuns.mockImplementation(
      async (_limit: number, before?: { runId: string }) =>
        before === undefined ? firstPage : secondPage,
    );
    store.readTask.mockImplementation(async (task: Task['task']) => ({
      task: githubTask('issue' in task ? task.issue : 1),
      revision: 1,
    }));

    const history = (await getAgentActivity()).runHistory;

    expect(store.listRecentRuns).toHaveBeenNthCalledWith(1, 24, undefined);
    expect(store.listRecentRuns).toHaveBeenNthCalledWith(2, 100, {
      updatedAt: minutesAgo(5),
      runId: 'octo/example#24/r1',
    });
    // Every run updated inside the window, across both pages; not the
    // run from before it.
    expect(history).toHaveLength(25);
  });

  it('continues older outcomes after a full first page with few terminal runs', async () => {
    const page = Array.from({ length: 24 }, (_, i) =>
      run({
        runId: `octo/example#${i + 1}/r1`,
        task: { repo: 'octo/example', issue: i + 1 },
        state: i < 3 ? 'finished' : 'running',
        ...(i < 3 ? { result: { ok: true } } : {}),
        updatedAt: minutesAgo(5),
      }),
    );
    store.listRecentRuns.mockImplementation(
      async (_limit: number, before?: { runId: string }) =>
        before === undefined ? page : [],
    );
    store.readTask.mockImplementation(async (task: Task['task']) => ({
      task: githubTask('issue' in task ? task.issue : 1),
      revision: 1,
    }));

    expect((await getAgentActivity()).olderOutcomes).toEqual({
      updatedAt: minutesAgo(5),
      runId: 'octo/example#24/r1',
    });
  });

  it('withholds the history when the feed stops advancing short of 30 minutes', async () => {
    store.listRecentRuns.mockResolvedValue(
      Array.from({ length: 100 }, (_, i) =>
        run({
          runId: `octo/example#${i + 1}/r1`,
          task: { repo: 'octo/example', issue: i + 1 },
          state: 'finished',
          result: { ok: true },
          updatedAt: minutesAgo(5),
        }),
      ),
    );
    store.readTask.mockImplementation(async (task: Task['task']) => ({
      task: githubTask('issue' in task ? task.issue : 1),
      revision: 1,
    }));

    expect((await getAgentActivity()).runHistory).toBeUndefined();
  });

  it('withholds the history when a run in it has no readable repository', async () => {
    store.listRecentRuns.mockResolvedValue([
      run({
        runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
        task: nativeTask().task,
        state: 'finished',
        result: { ok: true },
        updatedAt: minutesAgo(3),
      }),
    ]);
    store.readTask.mockResolvedValue(undefined);

    expect((await getAgentActivity()).runHistory).toBeUndefined();
  });

  it('withholds the history when the live and recent reads disagree', async () => {
    // The recent read still saw it running; the live read no longer did.
    const between = run({ updatedAt: minutesAgo(2) });
    store.listRecentRuns.mockResolvedValue([between]);
    store.readTask.mockResolvedValue({ task: githubTask(), revision: 1 });

    expect((await getAgentActivity()).runHistory).toBeUndefined();
  });

  it('withholds only the history when a history-only task is unreadable', async () => {
    const recent = Array.from({ length: 24 }, (_, i) =>
      run({
        runId: `octo/example#${i + 1}/r1`,
        task: { repo: 'octo/example', issue: i + 1 },
        state: 'finished',
        result: { ok: true },
        updatedAt: minutesAgo(1),
      }),
    );
    const historyOnly = run({
      runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      task: nativeTask().task,
      state: 'finished',
      result: { ok: true },
      updatedAt: minutesAgo(4),
    });
    store.listRecentRuns.mockResolvedValue([...recent, historyOnly]);
    store.readTask.mockImplementation(async (task: Task['task']) =>
      'workId' in task
        ? undefined
        : { task: githubTask(task.issue), revision: 1 },
    );

    const activity = await getAgentActivity();

    expect(activity.runHistory).toBeUndefined();
    expect(activity.warnings).toEqual([]);
  });
});

describe('getRecentOutcomesPage', () => {
  it('projects the terminal runs after a cursor and continues from the last run read', async () => {
    const before = { updatedAt: T0, runId: 'octo/example#1/r1' };
    const page = [
      run({
        runId: 'octo/example#2/r1',
        task: { repo: 'octo/example', issue: 2 },
        state: 'finished',
        result: { ok: true },
      }),
      run({
        runId: 'octo/example#3/r1',
        task: { repo: 'octo/example', issue: 3 },
        state: 'running',
      }),
      run({
        runId: 'octo/example#4/r1',
        task: { repo: 'octo/example', issue: 4 },
        state: 'finished',
        result: { ok: false, summary: 'agent-failed' },
      }),
    ];
    // One run past the page proves the feed continues.
    store.listRecentRuns.mockResolvedValue([
      ...page,
      run({
        runId: 'octo/example#5/r1',
        task: { repo: 'octo/example', issue: 5 },
        state: 'finished',
        result: { ok: true },
      }),
    ]);
    store.readTask.mockImplementation(async (task: Task['task']) => ({
      task: githubTask('issue' in task ? task.issue : 1),
      revision: 1,
    }));

    const result = await getRecentOutcomesPage(before, 3);

    expect(store.listRecentRuns).toHaveBeenCalledWith(4, before);
    expect(result.runs.map((outcome) => outcome.id)).toEqual([
      'octo/example#2/r1',
      'octo/example#4/r1',
    ]);
    expect(result.nextCursor).toEqual({
      updatedAt: T0,
      runId: 'octo/example#4/r1',
    });
    expect(result.warnings).toEqual([]);
  });

  it('ends the history when nothing follows a full page', async () => {
    store.listRecentRuns.mockResolvedValue([
      run({
        runId: 'octo/example#2/r1',
        task: { repo: 'octo/example', issue: 2 },
        state: 'finished',
        result: { ok: true },
      }),
    ]);
    store.readTask.mockImplementation(async (task: Task['task']) => ({
      task: githubTask('issue' in task ? task.issue : 1),
      revision: 1,
    }));
    const result = await getRecentOutcomesPage(
      { updatedAt: T0, runId: 'x' },
      1,
    );
    expect(result.runs).toHaveLength(1);
    expect(result.nextCursor).toBeUndefined();
  });

  it('ends the history at a short page and reports a failed read', async () => {
    store.listRecentRuns.mockResolvedValue([]);
    expect(await getRecentOutcomesPage({ updatedAt: T0, runId: 'x' })).toEqual({
      runs: [],
      warnings: [],
    });
    store.listRecentRuns.mockRejectedValue(new Error('unavailable'));
    expect(await getRecentOutcomesPage({ updatedAt: T0, runId: 'x' })).toEqual({
      runs: [],
      warnings: ['Older run outcomes unavailable.'],
    });
  });
});

describe('getAgentRunDay', () => {
  const finished = (
    runId: string,
    pipeline: string,
    updatedAt: string,
    ok = true,
  ): Run =>
    run({
      runId,
      pipeline,
      state: 'finished',
      updatedAt,
      result: { ok, summary: ok ? 'done' : 'failed' },
    } as Partial<Run>);

  it('totals every agent across the whole day, past the outcome feed', async () => {
    // Nine codex runs after a claude failure: the eight-run feed would lose
    // the claude failure; the day read keeps it.
    const codex = Array.from({ length: 9 }, (_, i) =>
      finished(`c${i}`, 'codex', `2026-08-28T11:${10 + i}:00.000Z`),
    ).reverse();
    store.listRecentRuns.mockResolvedValueOnce([
      ...codex,
      finished('claude-1', 'claude', '2026-08-28T09:00:00.000Z', false),
      finished('old', 'claude', '2026-08-26T09:00:00.000Z'),
    ]);
    const day = await getAgentRunDay(NOW);
    expect(day?.get('codex')).toMatchObject({ finished: 9, failed: 0 });
    expect(day?.get('claude')).toEqual({
      finished: 1,
      failed: 1,
      last: { conclusion: 'failure', updatedAt: '2026-08-28T09:00:00.000Z' },
    });
  });

  it('pages back until it passes the start of the day', async () => {
    const page = (start: number) =>
      Array.from({ length: 100 }, (_, i) =>
        finished(`r${start + i}`, 'claude', '2026-08-28T11:00:00.000Z'),
      );
    store.listRecentRuns
      .mockResolvedValueOnce(page(0))
      .mockResolvedValueOnce([
        finished('last', 'claude', '2026-08-27T11:00:00.000Z'),
      ]);
    const day = await getAgentRunDay(NOW);
    expect(store.listRecentRuns).toHaveBeenCalledTimes(2);
    expect(day?.get('claude')?.finished).toBe(100);
  });

  it('keeps a day of exactly the limit and only counts the day', async () => {
    let n = 0;
    store.listRecentRuns.mockImplementation(async () =>
      n >= AGENT_DAY_RUN_LIMIT
        ? [finished(`older${n++}`, 'claude', '2026-08-27T09:00:00.000Z')]
        : Array.from({ length: 100 }, () =>
            finished(`r${n++}`, 'claude', '2026-08-28T11:00:00.000Z'),
          ),
    );
    const day = await getAgentRunDay(NOW);
    expect(day?.get('claude')?.finished).toBe(AGENT_DAY_RUN_LIMIT);
  });

  it('says unavailable rather than undercount a day past its limit', async () => {
    let n = 0;
    store.listRecentRuns.mockImplementation(async () =>
      Array.from({ length: 100 }, () =>
        finished(`r${n++}`, 'claude', '2026-08-28T11:00:00.000Z'),
      ),
    );
    expect(await getAgentRunDay(NOW)).toBeUndefined();
    // It reads one page past the limit to tell a full day from a busier one.
    expect(n).toBeLessThanOrEqual(AGENT_DAY_RUN_LIMIT + 100);
  });

  it('says unavailable when the read fails', async () => {
    store.listRecentRuns.mockRejectedValueOnce(new Error('boom'));
    expect(await getAgentRunDay(NOW)).toBeUndefined();
  });
});

describe('liveByPipeline', () => {
  it('counts recoverable live runs per pipeline by status', () => {
    expect(
      liveByPipeline([
        run({ runId: 'a', state: 'running' }),
        run({ runId: 'b', state: 'pending' }),
        run({ runId: 'c', state: 'pending', pipeline: 'codex' }),
      ]),
    ).toEqual({
      claude: { running: 1, queued: 1 },
      codex: { running: 0, queued: 1 },
    });
  });
});
