import {
  MemoryStore,
  Orchestrator,
  type TaskId,
} from '@agent-lcars/orchestrator';
import type { WorkInternalKind } from '@agent-lcars/work';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  agentEventSubscriptionStore,
  type StoredAgentEventSubscription,
} from './agent-event-store';
import { getNativeInboxCards } from './native-inbox';
import type { WorkPrincipal } from './work-auth';

const ID = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const operator: WorkPrincipal = {
  principal: 'user:operator',
  subject: 'github:operator',
  via: 'session',
  pipelines: ['claude'],
  scopes: new Set(['work.operator']),
};
const payload = {
  origin: { principal: 'user:operator', channel: 'console' as const },
  spec: {
    title: 'Choose storage',
    description: 'Store the result',
    pipeline: 'claude' as const,
    target: { repo: 'jlapenna/agent-lcars' },
  },
};

beforeEach(() => {
  process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
    'jlapenna/agent-lcars';
});
afterEach(() => vi.restoreAllMocks());

/** Work the scheduler admitted: a follow-up LCARS started by itself is
 * internal, a developer's scheduled job is not. */
function scheduled(title: string, internal?: WorkInternalKind) {
  return {
    origin: {
      principal: 'svc:job-scheduler',
      channel: 'cron' as const,
      ...(internal && { internal }),
    },
    spec: { ...payload.spec, title },
  };
}

async function seed(
  store: MemoryStore,
  taskId: TaskId,
  summary: string,
  at: string,
  message = 'Which storage should I use?',
  work: typeof payload | ReturnType<typeof scheduled> = payload,
) {
  const orchestrator = new Orchestrator(store, { now: () => at });
  const admitted = await orchestrator.request({
    taskId,
    requestId: JSON.stringify(taskId),
    pipeline: 'claude',
    work,
  });
  if ('refused' in admitted) throw new Error(admitted.reason);
  await orchestrator.confirmDispatch(admitted.run.runId);
  await orchestrator.report(admitted.run.runId, {
    ok: summary === 'park' || summary === 'done' || summary === 'report',
    summary,
    message,
  });
  return orchestrator;
}

describe('native human decisions', () => {
  it('finds an older park past newer completed tasks, without duplicating GitHub parks or failures', async () => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, 'park', '2026-10-01T00:00:00Z');
    await seed(
      store,
      { repo: 'jlapenna/agent-lcars', issue: 2177 },
      'park',
      '2026-10-02T00:00:00Z',
    );
    await seed(
      store,
      { workId: 'failed-work' },
      'execution failure',
      '2026-10-02T00:00:00Z',
    );
    for (let issue = 1; issue <= 201; issue++) {
      await seed(
        store,
        { workId: `02${String(issue).padStart(24, '0')}` },
        'done',
        '2026-10-03T00:00:00Z',
      );
    }
    const cards = await getNativeInboxCards(store, operator);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      work: {
        id: `work:${ID}`,
        state: 'parked',
        runs: [{ result: { message: 'Which storage should I use?' } }],
      },
      canReply: true,
    });
  });

  it('reads only candidate tasks, with one batched run read and no scan of every task', async () => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, 'park', '2026-10-01T00:00:00Z');
    for (let issue = 1; issue <= 20; issue++)
      await seed(
        store,
        { workId: `02${String(issue).padStart(24, '0')}` },
        'done',
        '2026-10-03T00:00:00Z',
      );
    const perTask = vi.spyOn(store, 'listRuns');
    const batched = vi.spyOn(store, 'listRunsForTasks');
    const scan = vi.spyOn(store, 'listNativeTasks');

    const cards = await getNativeInboxCards(store, operator);

    expect(cards.map((card) => card.work.id)).toEqual([`work:${ID}`]);
    expect(batched).toHaveBeenCalledOnce();
    // Only the parked task's runs, not a scan of every native task.
    expect([...(await batched.mock.results[0]!.value).keys()]).toEqual([
      `work:${ID}`,
    ]);
    expect(scan.mock.calls.map(([, , state]) => state)).toEqual(['parked']);
    expect(perTask).not.toHaveBeenCalled();
  });

  it('never reads reports older than the window or GitHub parks', async () => {
    const store = new MemoryStore();
    const now = Date.parse('2026-10-20T00:00:00Z');
    const github = { repo: 'jlapenna/agent-lcars', issue: 2177 };
    await seed(store, { workId: ID }, 'report', '2026-10-19T00:00:00Z');
    await seed(store, { workId: 'old' }, 'report', '2026-10-01T00:00:00Z');
    await seed(store, github, 'park', '2026-10-19T00:00:00Z');
    const refs = vi.spyOn(store, 'listRunRefsWithSummary');
    const parked = vi.spyOn(store, 'listNativeTasks');
    const tasks = vi.spyOn(store, 'readTasks');
    const runs = vi.spyOn(store, 'listRunsForTasks');

    const cards = await getNativeInboxCards(store, operator, undefined, now);

    expect(cards.map((card) => card.work.id)).toEqual([`work:${ID}`]);
    expect(refs.mock.calls).toEqual([['report', '2026-10-13T00:00:00.000Z']]);
    expect(await refs.mock.results[0]!.value).toHaveLength(1);
    expect(await parked.mock.results[0]!.value).toEqual([]);
    expect(tasks.mock.calls).toEqual([[[{ workId: ID }]]]);
    expect(runs.mock.calls).toEqual([[[{ workId: ID }]]]);
  });

  it.each([
    undefined,
    { ...operator, scopes: new Set() },
    { ...operator, pipelines: ['codex'] },
  ])(
    'shows the question but withholds Reply without the operator and pipeline grant (%j)',
    async (principal) => {
      const store = new MemoryStore();
      await seed(store, { workId: ID }, 'park', '2026-10-01T00:00:00Z');
      expect((await getNativeInboxCards(store, principal))[0]?.canReply).toBe(
        false,
      );
    },
  );

  it('keeps a selected conversation visible after admission but removes it from human decisions', async () => {
    const store = new MemoryStore();
    const orchestrator = await seed(
      store,
      { workId: ID },
      'park',
      '2026-10-01T00:00:00Z',
    );
    await orchestrator.request({
      taskId: { workId: ID },
      requestId: 'reply',
      pipeline: 'claude',
    });
    expect(await getNativeInboxCards(store, operator)).toEqual([]);
    expect(
      (await getNativeInboxCards(store, operator, `work:${ID}`))[0],
    ).toMatchObject({
      work: { id: `work:${ID}`, state: 'running' },
      canReply: false,
    });
  });
});

describe('native event waits', () => {
  const subscription: StoredAgentEventSubscription = {
    id: '2741734dad69c6154b051a753d8822a9',
    key: 'github:pr:jlapenna/agent-lcars#3608',
    source: 'github:pr',
    kinds: ['merged'],
    until: 'merged',
    target: { type: 'work', workId: ID },
    createdAt: '2026-10-01T00:00:01Z',
  };
  const message = `Waiting on event: ${subscription.key} merged (subscription ${subscription.id})\n\nVerify delivery after the merge.`;
  async function waitingWork(waitMessage = message) {
    const store = new MemoryStore();
    await seed(
      store,
      { workId: ID },
      'park',
      '2026-10-01T00:00:00Z',
      waitMessage,
    );
    return store;
  }

  it('removes a verified automatic wait from the human queue while keeping its selected conversation and optional reply', async () => {
    const store = await waitingWork();
    vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(
      subscription,
    );
    expect(await getNativeInboxCards(store, operator)).toEqual([]);
    expect(
      await getNativeInboxCards(store, operator, `work:${ID}`),
    ).toMatchObject([
      {
        queued: false,
        canReply: true,
        waitingOnEvent: {
          key: subscription.key,
          kind: 'merged',
          subscriptionId: subscription.id,
        },
        work: { state: 'parked' },
      },
    ]);
  });

  it('accepts the subscription URI from a parked worker', async () => {
    const store = await waitingWork(
      message.replace(
        subscription.key,
        'lcars://github/pr/jlapenna/agent-lcars%233608?kinds=merged&exclude-self=true',
      ),
    );
    vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(
      subscription,
    );
    expect(await getNativeInboxCards(store, operator)).toEqual([]);
  });

  it.each([
    undefined,
    {
      ...subscription,
      target: { type: 'work' as const, workId: 'another-work' },
    },
    {
      ...subscription,
      target: { type: 'session' as const, sessionId: 'session', host: 'host' },
    },
    { ...subscription, key: 'github:pr:jlapenna/agent-lcars#3609' },
    { ...subscription, kinds: ['review'] },
  ])('keeps an unverified wait visible to humans (%j)', async (stored) => {
    const store = await waitingWork();
    vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(stored);
    expect(await getNativeInboxCards(store, operator)).toMatchObject([
      { queued: true, waitingOnEvent: undefined },
    ]);
  });

  it('keeps the handoff visible when the subscription read fails', async () => {
    const store = await waitingWork();
    vi.spyOn(agentEventSubscriptionStore, 'get').mockRejectedValue(
      new Error('unavailable'),
    );
    expect(await getNativeInboxCards(store, operator)).toMatchObject([
      { queued: true },
    ]);
  });

  it('keeps an accepted event out of the human queue after its until subscription is removed', async () => {
    const store = await waitingWork();
    vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(undefined);
    const orchestrator = new Orchestrator(store, {
      now: () => '2026-10-01T00:01:00Z',
    });
    await orchestrator.queueEventResume(
      { workId: ID },
      { deliveryId: `${subscription.id}:merged-event`, notice: 'PR merged' },
    );
    expect(await getNativeInboxCards(store, operator)).toEqual([]);
    expect(
      await getNativeInboxCards(store, operator, `work:${ID}`),
    ).toMatchObject([
      { queued: false, waitingOnEvent: { subscriptionId: subscription.id } },
    ]);
  });

  it.each([9, 10])(
    'requires a human after ten automatic resumes (%i)',
    async (admitted) => {
      const store = await waitingWork();
      vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(
        subscription,
      );
      const current = await store.readTask({ workId: ID });
      if (!current) throw new Error('missing task');
      vi.spyOn(store, 'readTask').mockResolvedValue({
        ...current,
        task: {
          ...current.task,
          eventResumes: {
            received: admitted,
            admitted,
            pending: [],
            recent: [],
          },
        },
      });
      expect((await getNativeInboxCards(store, operator)).length).toBe(
        admitted === 10 ? 1 : 0,
      );
    },
  );

  it('preserves a later human handoff even if an old subscription remains', async () => {
    const store = new MemoryStore();
    await seed(
      store,
      { workId: ID },
      'park',
      '2026-10-01T00:00:00Z',
      'Human ask: Approve production rollout.',
    );
    vi.spyOn(agentEventSubscriptionStore, 'get').mockResolvedValue(
      subscription,
    );
    expect(await getNativeInboxCards(store, operator)).toMatchObject([
      { queued: true, waitingOnEvent: undefined },
    ]);
  });
});

describe('native reports', () => {
  const at = '2026-10-01T00:00:00Z';
  const day = 86_400_000;

  it('lists a fresh report as a queued report card that accepts a follow-up', async () => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, 'report', at);
    const cards = await getNativeInboxCards(
      store,
      operator,
      undefined,
      Date.parse(at) + day,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: 'report',
      queued: true,
      canReply: true,
      work: { state: 'done' },
    });
  });

  it('drops a report older than the Inbox window but keeps it readable when selected', async () => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, 'report', at);
    const later = Date.parse(at) + 8 * day;
    expect(
      await getNativeInboxCards(store, operator, undefined, later),
    ).toEqual([]);
    expect(
      await getNativeInboxCards(store, operator, `work:${ID}`, later),
    ).toMatchObject([{ kind: 'report', queued: false }]);
  });

  it('never lists an ordinary done item', async () => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, 'done', at);
    expect(
      await getNativeInboxCards(store, operator, undefined, Date.parse(at)),
    ).toEqual([]);
  });
});

it('lists Linear triage owner decisions with source links and no coding-reply control', async () => {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, {
    now: () => '2026-11-04T10:00:00.000Z',
  });
  const taskId = { workId: ID };
  const issue = {
    reference: {
      tracker: 'linear' as const,
      organizationId: '11111111-1111-4111-8111-111111111111',
      issueId: '44444444-4444-4444-8444-444444444444',
    },
    identifier: 'ENG-42',
    title: 'A bug',
    description: 'Evidence needed',
    url: 'https://linear.app/example/issue/ENG-42',
    state: 'open' as const,
    updatedAt: '2026-11-04T10:00:00.000Z',
    labels: [],
    assignees: [],
  };
  const result = await orchestrator.request({
    taskId,
    requestId: 'triage',
    pipeline: 'claude',
    issue,
    work: {
      ...payload,
      origin: { principal: 'svc:fleet-triage', channel: 'linear' },
      spec: { ...payload.spec, deliverable: 'report' },
    },
  });
  if ('refused' in result) throw new Error(result.reason);
  await orchestrator.confirmDispatch(result.run.runId);
  await orchestrator.report(result.run.runId, {
    ok: true,
    summary: 'report',
    message: JSON.stringify({
      sourceRevision: 'revision',
      disposition: 'needs-owner',
      summary: 'Choose the expected behavior',
      evidence: ['Two conflicting requirements'],
      acceptanceCriteria: [],
      labels: [],
    }),
  });
  const cards = await getNativeInboxCards(
    store,
    operator,
    undefined,
    Date.parse('2026-11-04T10:01:00Z'),
  );
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    canReply: false,
    kind: 'report',
    work: { issue },
  });
  await orchestrator.refreshIssue(taskId, {
    ...issue,
    state: 'closed',
    updatedAt: '2026-11-04T10:02:00.000Z',
  });
  expect(
    await getNativeInboxCards(
      store,
      operator,
      undefined,
      Date.parse('2026-11-04T10:03:00Z'),
    ),
  ).toEqual([]);
  expect(
    (
      await getNativeInboxCards(
        store,
        operator,
        cards[0]!.work.id,
        Date.parse('2026-11-04T10:03:00Z'),
      )
    )[0],
  ).toMatchObject({ queued: false, canReply: false });
});

describe('verification reports', () => {
  const at = '2026-12-25T00:00:00Z';
  const verify = scheduled('Verify PR #7', 'verification');
  const results = (...statuses: string[]) =>
    JSON.stringify({
      head: 'a'.repeat(40),
      review: 1,
      tests: statuses.map((status, i) => ({
        index: i + 1,
        status,
        source: 'isolated',
        test: `suite > case ${i}`,
      })),
    });
  const listed = async (
    message: string,
    { summary = 'report', work = verify, selected = '' } = {},
  ) => {
    const store = new MemoryStore();
    await seed(store, { workId: ID }, summary, at, message, work);
    const cards = await getNativeInboxCards(
      store,
      operator,
      selected || undefined,
      Date.parse(at),
    );
    return cards.map(({ kind, queued }) => ({ kind, queued }));
  };

  it.each([
    ['every test passed', results('passed', 'passed')],
    ['no test was found', results()],
  ])(
    'leaves out a finished report when %s, and only opens it by link',
    async (_case, message) => {
      expect(await listed(message)).toEqual([]);
      expect(await listed(message, { selected: `work:${ID}` })).toEqual([
        { kind: 'report', queued: false },
      ]);
    },
  );

  it.each([
    ['names a failed test', results('passed', 'failed')],
    ['cannot be read', 'The checkout was unavailable.'],
  ])('lists a report that %s', async (_case, message) => {
    expect(await listed(message)).toEqual([{ kind: 'report', queued: true }]);
  });

  it('lists a verification that stops for a person', async () => {
    expect(
      await listed('Which environment should I use?', { summary: 'park' }),
    ).toEqual([{ kind: 'decision', queued: true }]);
  });

  it('lists reports from all other work', async () => {
    const card = [{ kind: 'report', queued: true }];
    expect(
      await listed(
        '{"cause":"provider","transient":true,"recommendation":"Wait."}',
        {
          work: scheduled(
            'Investigate scheduled failure nightly',
            'investigation',
          ),
        },
      ),
    ).toEqual(card);
    // The same text from work LCARS did not start for itself.
    expect(
      await listed(results('passed'), { work: scheduled('nightly-fixture') }),
    ).toEqual(card);
  });
});
