import { taskKey } from '@agent-lcars/orchestrator';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getAuthoritativeQueueItems } from './authoritative-queue';

const { getWatchedRepos, listOpenGithubAnchorProjectionPage, listRuns } =
  vi.hoisted(() => ({
    listOpenGithubAnchorProjectionPage: vi.fn(),
    listRuns: vi.fn(),
    getWatchedRepos: vi.fn(() => [{ owner: 'jlapenna', name: 'agent-lcars' }]),
  }));

vi.mock('./orchestrator-runtime', () => {
  return {
    createOrchestratorRuntime: () => ({
      store: {
        listOpenGithubAnchorProjectionPage,
        listRuns,
        // The queue reads every needs-human item's runs in one batch; this
        // fake answers it from the per-task `listRuns` mock.
        listRunsForTasks: async (ids: Parameters<typeof taskKey>[0][]) =>
          new Map(
            await Promise.all(
              ids.map(async (id) => [taskKey(id), await listRuns(id)] as const),
            ),
          ),
      },
    }),
  };
});

vi.mock('./github-client', () => ({ getWatchedRepos }));

describe('getAuthoritativeQueueItems', () => {
  beforeEach(() => {
    listOpenGithubAnchorProjectionPage.mockReset();
    listRuns.mockReset().mockResolvedValue([]);
    getWatchedRepos.mockReset();
    getWatchedRepos.mockReturnValue([
      { owner: 'jlapenna', name: 'agent-lcars' },
    ]);
  });

  it('renders webhook anchors from the control-plane store without a GitHub client', async () => {
    listOpenGithubAnchorProjectionPage.mockResolvedValue({
      projections: [
        {
          anchor: { repo: 'jlapenna/agent-lcars', issue: 42 },
          kind: 'issue',
          state: 'open',
          title: 'Need a maintainer decision',
          body: 'Choose the cutover window.',
          url: 'https://github.com/jlapenna/agent-lcars/issues/42',
          labels: ['status:needs-human'],
          assigneeLogins: ['jlapenna'],
          sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
          observedAt: '2026-08-30T12:00:01.000Z',
        },
      ],
    });

    await expect(getAuthoritativeQueueItems()).resolves.toEqual({
      items: [
        expect.objectContaining({
          kind: 'issue',
          number: 42,
          actionTypes: ['needs-human'],
          assigneeLogins: ['jlapenna'],
        }),
      ],
    });
    expect(listOpenGithubAnchorProjectionPage).toHaveBeenCalledWith({
      limit: 200,
    });
  });

  it('preserves stored review, merge, check, thread, comment, and hierarchy signals', async () => {
    listOpenGithubAnchorProjectionPage.mockResolvedValueOnce({
      projections: [
        {
          anchor: { repo: 'jlapenna/agent-lcars', issue: 43 },
          kind: 'pr',
          state: 'open',
          title: 'Preserve the durable queue semantics',
          body: 'Closes #41',
          url: 'https://github.com/jlapenna/agent-lcars/pull/43',
          labels: ['status:post-deploy-action'],
          assigneeLogins: [],
          lastComment: {
            body: 'Verify after deploy.',
            url: 'https://github.com/jlapenna/agent-lcars/issues/43#issuecomment-1',
            author: 'jlapenna',
          },
          parentNumber: 40,
          subIssues: { total: 3, completed: 2 },
          linkedIssueNumbers: [41],
          draft: false,
          mergeableState: 'blocked',
          requestedReviewerLogins: ['jlapenna'],
          checkRuns: [
            {
              id: '1',
              name: 'Verify',
              url: 'https://github.com/jlapenna/agent-lcars/runs/1',
              status: 'completed',
              conclusion: 'failure',
              updatedAt: '2026-08-30T12:00:00.000Z',
            },
          ],
          unresolvedReviewThreadCount: 2,
          sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
          observedAt: '2026-08-30T12:00:01.000Z',
        },
      ],
    });

    await expect(getAuthoritativeQueueItems()).resolves.toEqual({
      items: [
        expect.objectContaining({
          actionTypes: expect.arrayContaining([
            'post-deploy-action',
            'review-requested',
            'run-failed',
          ]),
          lastCommentBody: 'Verify after deploy.',
          parentNumber: 40,
          subIssues: { total: 3, completed: 2 },
          linkedIssueNumbers: [41],
          failingChecks: [{ name: 'Verify', url: expect.any(String) }],
          unresolvedReviewThreadCount: 2,
        }),
      ],
    });
  });

  it('uses canonical labels and excludes agent labels for opted-out repositories', async () => {
    getWatchedRepos.mockReturnValueOnce([
      {
        owner: 'jlapenna',
        name: 'agent-lcars',
        agents: false,
      },
    ]);
    listOpenGithubAnchorProjectionPage.mockResolvedValueOnce({
      projections: [
        {
          anchor: { repo: 'jlapenna/agent-lcars', issue: 44 },
          kind: 'issue',
          state: 'open',
          title: 'Opted-out queue work',
          body: '',
          url: 'https://github.com/jlapenna/agent-lcars/issues/44',
          labels: ['agent:codex'],
          assigneeLogins: [],
          sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
          observedAt: '2026-08-30T12:00:01.000Z',
        },
        {
          anchor: { repo: 'jlapenna/agent-lcars', issue: 45 },
          kind: 'issue',
          state: 'open',
          title: 'Unrelated open anchor',
          body: '',
          url: 'https://github.com/jlapenna/agent-lcars/issues/45',
          labels: ['documentation'],
          assigneeLogins: [],
          sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
          observedAt: '2026-08-30T12:00:01.000Z',
        },
        {
          anchor: { repo: 'unconfigured/repo', issue: 46 },
          kind: 'issue',
          state: 'open',
          title: 'Must not use a default selector config',
          body: '',
          url: 'https://github.com/unconfigured/repo/issues/46',
          labels: ['agent:codex'],
          assigneeLogins: [],
          sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
          observedAt: '2026-08-30T12:00:01.000Z',
        },
      ],
    });

    await expect(getAuthoritativeQueueItems()).resolves.toEqual({
      items: [],
    });
  });

  it('selects an actionable older anchor after paging past 200 newer unrelated projections', async () => {
    const unrelated = Array.from({ length: 200 }, (_, index) => ({
      anchor: { repo: 'jlapenna/agent-lcars', issue: index + 1 },
      kind: 'issue' as const,
      state: 'open' as const,
      title: `Unrelated ${index + 1}`,
      body: '',
      url: `https://github.com/jlapenna/agent-lcars/issues/${index + 1}`,
      labels: ['documentation'],
      assigneeLogins: [],
      sourceUpdatedAt: `2026-08-30T12:${String(59 - (index % 60)).padStart(2, '0')}:00.000Z`,
      observedAt: '2026-08-30T13:00:00.000Z',
    }));
    const cursor = {
      sourceUpdatedAt: unrelated.at(-1)?.sourceUpdatedAt as string,
      anchor: unrelated.at(-1)?.anchor as { repo: string; issue: number },
    };
    listOpenGithubAnchorProjectionPage.mockResolvedValueOnce({
      projections: unrelated,
      nextCursor: cursor,
    });
    listOpenGithubAnchorProjectionPage.mockResolvedValueOnce({
      projections: [
        {
          anchor: { repo: 'jlapenna/agent-lcars', issue: 201 },
          kind: 'issue',
          state: 'open',
          title: 'Older actionable anchor',
          body: '',
          url: 'https://github.com/jlapenna/agent-lcars/issues/201',
          labels: ['status:needs-human'],
          assigneeLogins: [],
          sourceUpdatedAt: '2026-08-29T12:00:00.000Z',
          observedAt: '2026-08-29T12:00:01.000Z',
        },
      ],
    });

    await expect(getAuthoritativeQueueItems()).resolves.toEqual({
      items: [expect.objectContaining({ number: 201 })],
    });
    expect(listOpenGithubAnchorProjectionPage).toHaveBeenNthCalledWith(1, {
      limit: 200,
    });
    expect(listOpenGithubAnchorProjectionPage).toHaveBeenNthCalledWith(2, {
      limit: 200,
      cursor,
    });
  });
});

it('shows only the current parked run summary, never an older handoff after new work starts', async () => {
  const actions = [
    { text: 'Run the check', command: 'verify --target prod' },
    { text: 'Reply with the result' },
  ];
  listOpenGithubAnchorProjectionPage.mockResolvedValue({
    projections: [
      {
        anchor: { repo: 'jlapenna/agent-lcars', issue: 42 },
        kind: 'issue',
        state: 'open',
        title: 'Need help',
        body: '',
        url: 'https://github.com/jlapenna/agent-lcars/issues/42',
        labels: ['status:needs-human'],
        assigneeLogins: [],
        sourceUpdatedAt: '2026-10-17T00:00:00Z',
        observedAt: '2026-10-17T00:00:00Z',
      },
    ],
  });
  const parked = {
    runId: 'jlapenna/agent-lcars#42/r1',
    task: { repo: 'jlapenna/agent-lcars', issue: 42 },
    createdAt: '2026-10-17T00:00:00Z',
    state: 'finished',
    result: {
      ok: true,
      summary: 'park',
      humanNeededActions: actions,
      message: 'Human ask: Approve staging.\nHuman approval: Approve staging',
    },
  };
  listRuns.mockResolvedValue([parked]);
  expect(
    (await getAuthoritativeQueueItems()).items[0].humanDecision,
  ).toBeUndefined();
  listRuns.mockResolvedValue([
    {
      ...parked,
      result: {
        ...parked.result,
        ref: 'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-1',
      },
    },
  ]);
  expect((await getAuthoritativeQueueItems()).items[0].humanDecision).toEqual({
    ask: 'Approve staging.',
    runId: parked.runId,
    choices: [{ kind: 'approval', label: 'Approve staging' }],
  });
  expect(
    (await getAuthoritativeQueueItems()).items[0].humanNeededActions,
  ).toEqual(actions);
  listRuns.mockResolvedValue([
    parked,
    {
      ...parked,
      runId: 'jlapenna/agent-lcars#42/r2',
      createdAt: '2026-10-17T01:00:00Z',
      state: 'running',
      result: undefined,
      params: { replyExpectedParkedRunId: parked.runId },
    },
  ]);
  expect(
    (await getAuthoritativeQueueItems()).items[0].humanNeededActions,
  ).toBeUndefined();
  expect(
    (await getAuthoritativeQueueItems()).items[0].actionTypes,
  ).not.toContain('needs-human');
  for (const [state, actionTypes] of [
    ['lost', ['run-failed']],
    ['finished', ['run-failed']],
    ['canceled', []],
  ] as const) {
    listRuns.mockResolvedValue([
      parked,
      {
        ...parked,
        runId: 'jlapenna/agent-lcars#42/r2',
        createdAt: '2026-10-17T01:00:00Z',
        state,
        result: undefined,
        params: { replyExpectedParkedRunId: parked.runId },
      },
    ]);
    const [item] = (await getAuthoritativeQueueItems()).items;
    expect(item.actionTypes).toEqual(actionTypes);
    expect(item.humanDecision).toBeUndefined();
  }
  const page = await listOpenGithubAnchorProjectionPage();
  listOpenGithubAnchorProjectionPage.mockResolvedValueOnce({
    projections: [
      {
        ...page.projections[0],
        kind: 'pr',
        checkRuns: [
          {
            id: 'verify',
            name: 'Verify',
            url: 'https://github.com/jlapenna/agent-lcars/runs/1',
            status: 'completed',
            conclusion: 'failure',
            updatedAt: '2026-10-17T02:00:00Z',
          },
        ],
      },
    ],
  });
  listRuns.mockResolvedValue([
    parked,
    {
      ...parked,
      runId: 'jlapenna/agent-lcars#42/r2',
      createdAt: '2026-10-17T01:00:00Z',
      params: { replyExpectedParkedRunId: parked.runId },
      result: { ok: true, summary: 'pull-request' },
    },
  ]);
  const [ciDecision] = (await getAuthoritativeQueueItems()).items;
  expect(ciDecision.actionTypes).toEqual(['run-failed']);
  expect(ciDecision.decisionRunId).toBeUndefined();

  listRuns.mockRejectedValue(new Error('datastore temporarily unavailable'));
  expect((await getAuthoritativeQueueItems()).items[0]).toMatchObject({
    number: 42,
    actionTypes: ['needs-human'],
  });
});

it('says so when a question could not be read', async () => {
  listOpenGithubAnchorProjectionPage.mockResolvedValue({
    projections: [
      {
        anchor: { repo: 'jlapenna/agent-lcars', issue: 9 },
        kind: 'issue',
        state: 'open',
        title: 'Pick a region',
        body: '',
        url: 'https://github.com/jlapenna/agent-lcars/issues/9',
        labels: ['status:needs-human'],
        assigneeLogins: [],
        sourceUpdatedAt: '2026-12-25T12:00:00.000Z',
        observedAt: '2026-12-25T12:00:00.000Z',
      },
    ],
  });
  listRuns.mockRejectedValue(new Error('Firestore down'));
  const { items, warnings } = await getAuthoritativeQueueItems();
  expect(items).toHaveLength(1);
  expect(warnings).toEqual([
    expect.stringContaining('questions could not be read'),
  ]);
});
