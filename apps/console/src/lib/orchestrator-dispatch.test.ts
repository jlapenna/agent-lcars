// @vitest-environment node

import {
  decidedRun,
  deriveItemState,
  externalizeRunMessage,
  isRefusal,
  MemoryStore,
  Orchestrator,
  type Run,
  type TaskId,
} from '@agent-lcars/orchestrator';
import type { WorkOrigin } from '@agent-lcars/work';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DispatchTokenProvider } from './github-app-tokens';
import {
  describeLostOutcome,
  drainOutbox,
  outcomeCommentBody,
} from './orchestrator-dispatch';
import type {
  OutcomeWebhookPayload,
  OutcomeWebhookTarget,
} from './outcome-webhook';

// Work state changes queue agent events; these tests do not cover routing.
vi.mock('./agent-event-routing', () => ({
  defaultAgentEventPublisher: { publish: vi.fn() },
  routeAgentEvent: vi.fn(async () => ({ eventId: 'unused', deliveries: [] })),
}));

const TASK: TaskId = { repo: 'octo/example', issue: 7 };
const NOW = '2026-08-29T12:00:00.000Z';
const tokens: DispatchTokenProvider = { tokenFor: async () => 'test-token' };

function fixture() {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, { now: () => NOW });
  return { store, orchestrator };
}

async function requested(
  orchestrator: Orchestrator,
  taskId = TASK,
  params?: Record<string, string>,
) {
  const outcome = await orchestrator.request({
    taskId,
    requestId: 'request-1',
    pipeline: 'codex',
    ...(params && { params }),
    work: {
      origin: { principal: 'test:orchestrator-dispatch', channel: 'api' },
      spec: {
        title: 'Dispatch test work',
        description: 'Current Work payload for the dispatch test.',
        pipeline: 'codex',
        target:
          'repo' in taskId ? { repo: taskId.repo } : { workId: taskId.workId },
      },
    },
  });
  if (isRefusal(outcome)) {
    throw new Error(`unexpected refusal: ${outcome.reason}`);
  }
  return decidedRun(outcome);
}

describe('drainOutbox QueueExecutor dispatch', () => {
  it('enqueues every admitted provider run without a GitHub Actions workflow dispatch', async () => {
    const { store, orchestrator } = fixture();
    const run = await requested(orchestrator);
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return new Response(
        JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
        { status: 201 },
      );
    }) as typeof fetch;

    const result = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
    });

    expect(result.dispatched).toEqual([run.runId]);
    expect(calls).toEqual([
      'https://api.github.com/repos/octo/example/issues/7/reactions',
      'https://api.github.com/repos/octo/example/issues/7/assignees',
    ]);
    expect(calls.some((url) => url.includes('/actions/workflows/'))).toBe(
      false,
    );
    expect((await store.readRun(run.runId))?.queue).toMatchObject({
      state: 'queued',
    });
    expect((await store.readRun(run.runId))?.state).toBe('running');
  });

  it('enqueues a native work run without calling GitHub', async () => {
    const { store, orchestrator } = fixture();
    const run = await requested(orchestrator, {
      workId: '01J5Z3K9QX8F0N2B4V6C8D1E4H',
    });
    const fetchImpl = vi.fn() as typeof fetch;

    const result = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
    });

    expect(result.dispatched).toEqual([run.runId]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await store.readRun(run.runId))?.queue).toMatchObject({
      state: 'queued',
    });
  });
});

/** Requests a native work item carrying the given origin, for the
 *  native-outcome-webhook tests below -- `requested()` above always uses a
 *  fixed `{ principal, channel: 'api' }` origin, which can't carry a
 *  thread. */
async function requestedWithOrigin(
  orchestrator: Orchestrator,
  origin: WorkOrigin,
  workId = '01J5Z3K9QX8F0N2B4V6C8D1E4H',
) {
  const outcome = await orchestrator.request({
    taskId: { workId },
    requestId: 'request-1',
    pipeline: 'codex',
    params: { mode: 'implement' },
    work: {
      origin,
      spec: {
        title: 'Dispatch test work',
        description: 'Current Work payload for the dispatch test.',
        pipeline: 'codex',
        target: { repo: 'octo/example' },
      },
    },
  });
  if (isRefusal(outcome)) {
    throw new Error(`unexpected refusal: ${outcome.reason}`);
  }
  return decidedRun(outcome);
}

describe('drainOutbox settles outcome entries for every stored Work shape', () => {
  it('settles a repository-owned Goose recipe Work without delivery', async () => {
    const f = fixture();
    const outcome = await f.orchestrator.request({
      taskId: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E4J' },
      requestId: 'request-goose-1',
      pipeline: 'goose',
      work: {
        origin: { principal: 'svc:production-verifier', channel: 'api' },
        spec: {
          title: 'weekly-security-audit · octo/example',
          description: 'Report-only audit.',
          pipeline: 'goose',
          priority: 'background',
          target: { repo: 'octo/example' },
          jobOccurrence: 'f'.repeat(64),
        },
      },
    });
    if (isRefusal(outcome))
      throw new Error(`unexpected refusal: ${outcome.reason}`);
    const run = decidedRun(outcome);
    const decision = await f.orchestrator.report(run.runId, {
      ok: false,
      summary: 'failed',
      message: 'launch refused',
    });
    expect(decision.outbox.map((entry) => entry.entryId)).toContain(
      `outcome/${run.runId}`,
    );
    const deliver = vi.fn();
    const fetchImpl = vi.fn(
      async () => new Response(null, { status: 204 }),
    ) as unknown as typeof fetch;
    const result = await drainOutbox({
      ...f,
      tokens,
      fetchImpl,
      deliverOutcomeWebhook: deliver,
    });
    expect(result.failed).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('drainOutbox native outcome webhook delivery', () => {
  const THREAD = 'T0123/C0456/1788673935.123456';
  const SLACK_TARGET = {
    url: 'https://bot.example/outcome',
    audience: 'sprinkles-lcars-bot',
  };

  afterEach(() => {
    delete process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'];
  });

  it('records a missing native task as a permanent outcome failure', async () => {
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'test:orchestrator-dispatch',
      channel: 'api',
    });
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });
    vi.spyOn(store, 'readTask').mockResolvedValue(undefined);

    const result = await drainOutbox({
      store,
      orchestrator,
      tokens,
      now: () => NOW,
    });
    const entryId = `outcome/${run.runId}`;
    expect(result.failed).toContainEqual({
      entryId,
      error: expect.stringContaining('has no spec.target.repo'),
    });
    const { outstandingOutbox } = await store.readLifecycleMetricRecords({
      since: NOW,
      until: NOW,
    });
    expect(outstandingOutbox).not.toContainEqual(
      expect.objectContaining({ runId: run.runId, kind: 'report-outcome' }),
    );
  });

  it('retries a Linear API failure through the durable outcome outbox', async () => {
    const org = '11111111-1111-4111-8111-111111111111';
    const issueId = '44444444-4444-4444-8444-444444444444';
    vi.stubEnv('AGENT_LCARS_LINEAR_API_KEY', 'test-linear-key');
    try {
      const { store, orchestrator } = fixture();
      const run = await requestedWithOrigin(orchestrator, {
        principal: 'svc:linear',
        channel: 'linear',
        thread: JSON.stringify({ organizationId: org, issueId }),
      });
      await orchestrator.report(run.runId, {
        ok: true,
        summary: 'park',
        message: 'Which database?',
      });
      let unavailable = true;
      const posted: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        if (unavailable) return new Response('', { status: 503 });
        const { query, variables } = JSON.parse(init?.body as string);
        if (query.includes('query LcarsIssue('))
          return Response.json({
            data: {
              organization: { id: org },
              issue: {
                id: issueId,
                identifier: 'ENG-42',
                title: 'Search',
                url: 'https://linear.app/example/issue/ENG-42',
                updatedAt: NOW,
                team: { id: org },
                state: { id: issueId, name: 'Todo', type: 'unstarted' },
                assignee: null,
                labels: { nodes: [], pageInfo: { hasNextPage: false } },
              },
            },
          });
        if (variables.input) {
          posted.push(variables.input.body);
          return Response.json({
            data: {
              commentCreate: {
                success: true,
                comment: { id: variables.input.id, issue: { id: issueId } },
              },
            },
          });
        }
        return Response.json({
          data: { organization: { id: org }, comments: { nodes: [] } },
        });
      });
      const first = await drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl,
        now: () => NOW,
      });
      expect(first.reported).toEqual([]);
      expect(first.failed).toHaveLength(1);
      unavailable = false;
      const retry = await drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl,
        now: () => new Date(Date.parse(NOW) + 61_000).toISOString(),
      });
      expect(retry.failed).toEqual([]);
      expect(retry.reported).toEqual([run.runId]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain('Which database?');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('delivers the outcome webhook for a slack-origin item with a thread', async () => {
    process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'] = JSON.stringify({
      slack: SLACK_TARGET,
    });
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'svc:sprinkles-lcars-bot',
      channel: 'slack',
      thread: THREAD,
    });
    await orchestrator.report(run.runId, {
      ok: true,
      summary: 'park',
      message: 'Which database should I use?',
    });

    const deliverOutcomeWebhook = vi.fn().mockResolvedValue(undefined);
    const result = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
    });

    expect(result.reported).toEqual([run.runId]);
    expect(deliverOutcomeWebhook).toHaveBeenCalledTimes(1);
    expect(deliverOutcomeWebhook).toHaveBeenCalledWith(SLACK_TARGET, {
      itemId: '01J5Z3K9QX8F0N2B4V6C8D1E4H',
      runId: run.runId,
      state: 'finished',
      ok: true,
      parked: true,
      message: 'Which database should I use?',
      thread: THREAD,
      consoleUrl: 'https://lcars.jlapenna.net/work/01J5Z3K9QX8F0N2B4V6C8D1E4H',
    });
  });

  it('keeps the outcome webhook small and marks a longer message as continued', async () => {
    process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'] = JSON.stringify({
      slack: SLACK_TARGET,
    });
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'svc:sprinkles-lcars-bot',
      channel: 'slack',
      thread: THREAD,
    });
    const report = 'r'.repeat(50_000);
    await orchestrator.report(
      run.runId,
      await externalizeRunMessage(store, run.runId, {
        ok: true,
        summary: 'park',
        message: report,
      }),
    );

    const deliverOutcomeWebhook = vi.fn().mockResolvedValue(undefined);
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
    });

    expect(deliverOutcomeWebhook).toHaveBeenCalledWith(
      SLACK_TARGET,
      expect.objectContaining({
        message: expect.stringMatching(/omitted from this preview/u),
        messageTruncated: true,
      }),
    );
  });

  it('does not deliver when the origin has no thread', async () => {
    process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'] = JSON.stringify({
      slack: SLACK_TARGET,
    });
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'svc:sprinkles-lcars-bot',
      channel: 'slack',
    });
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });

    const deliverOutcomeWebhook = vi.fn();
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
    });

    expect(deliverOutcomeWebhook).not.toHaveBeenCalled();
  });

  it('does not deliver when no webhook target is configured for the channel', async () => {
    // AGENT_LCARS_OUTCOME_WEBHOOKS deliberately left unset.
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'svc:sprinkles-lcars-bot',
      channel: 'slack',
      thread: THREAD,
    });
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });

    const deliverOutcomeWebhook = vi.fn();
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
    });

    expect(deliverOutcomeWebhook).not.toHaveBeenCalled();
  });

  it('keeps posting a GitHub anchor outcome comment and never attempts a webhook, even when one is configured for it', async () => {
    process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'] = JSON.stringify({
      github: SLACK_TARGET,
    });
    const { store, orchestrator } = fixture();
    const run = await requested(orchestrator);
    await orchestrator.report(run.runId, { ok: true });

    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    const deliverOutcomeWebhook = vi.fn();

    const result = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
      deliverOutcomeWebhook,
      now: () => NOW,
    });

    expect(deliverOutcomeWebhook).not.toHaveBeenCalled();
    expect(result.reported).toEqual([run.runId]);
    expect(calls).toContain(
      'https://api.github.com/repos/octo/example/issues/7/comments',
    );
  });

  it('releases the entry for retry with backoff -- never settling it done -- when webhook delivery fails, and retries it successfully once backoff elapses', async () => {
    process.env['AGENT_LCARS_OUTCOME_WEBHOOKS'] = JSON.stringify({
      slack: SLACK_TARGET,
    });
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, {
      principal: 'svc:sprinkles-lcars-bot',
      channel: 'slack',
      thread: THREAD,
    });
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });

    let attempt = 0;
    const deliverOutcomeWebhook = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('bot unreachable');
    });

    const result1 = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
      now: () => NOW,
    });
    expect(result1.failed.map((f) => f.error)).toEqual(['bot unreachable']);
    expect(result1.reported).toEqual([]);

    // Immediately retrying, before backoff elapses, must not reclaim it.
    const resultImmediate = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
      now: () => NOW,
    });
    expect(deliverOutcomeWebhook).toHaveBeenCalledTimes(1);
    expect(resultImmediate.reported).toEqual([]);

    // Past the backoff window (OUTBOX_BACKOFF_BASE_MS), the same entry is
    // retried -- exactly the GitHub outcome-comment failure path -- and
    // this time succeeds. Never a lost run.
    const laterNow = new Date(Date.parse(NOW) + 61_000).toISOString();
    const result2 = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: vi.fn() as typeof fetch,
      deliverOutcomeWebhook,
      now: () => laterNow,
    });
    expect(deliverOutcomeWebhook).toHaveBeenCalledTimes(2);
    expect(result2.reported).toEqual([run.runId]);
  });
});

/** A minimal, valid `Run`, none of `outcomeCommentBody`'s callers'
 *  machinery -- it is a pure function of a `Run`, so this fixture skips
 *  the orchestrator entirely. */
function run(over: Partial<Run> = {}): Run {
  return {
    runId: `${TASK.repo}#${TASK.issue}/r1`,
    task: TASK,
    state: 'finished',
    pipeline: 'claude',
    requestId: 'r1',
    requestSource: 'caller',
    events: [],
    leaseExpiresAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

describe.each([
  { ok: false, summary: 'failed', method: undefined },
  { ok: true, summary: 'park', method: 'POST' },
  { ok: true, summary: 'pull-request', method: 'DELETE' },
])('outcome ordering for $summary', ({ ok, summary, method }) => {
  it.each([
    ['/r2', true],
    ['/r9007199254740991', true],
    ['/missing', false],
    ['/r9007199254740993', false],
  ])(
    'only suppresses label changes for a known newer run: %s',
    async (suffix, suppress) => {
      const { store, orchestrator } = fixture();
      const original = await requested(orchestrator);
      await orchestrator.report(original.runId, { ok, summary });
      // A later successful result resolves an old failure; a later park
      // preserves the human-needed signal against an old success.
      vi.spyOn(store, 'listRuns').mockResolvedValue([
        run({
          runId: `octo/example#7${suffix}`,
          result:
            method === 'DELETE' ? { ok: true, summary: 'park' } : { ok: true },
        }),
      ]);
      const fetchImpl = vi.fn(
        async (_url: RequestInfo | URL, _init?: RequestInit) =>
          new Response(null, { status: 201 }),
      );
      const result = await drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl: fetchImpl as typeof fetch,
        now: () => NOW,
      });
      expect(result.reported).toEqual([original.runId]);
      const labelCalls = fetchImpl.mock.calls.filter(([url]) =>
        String(url).includes('/labels'),
      );
      expect(labelCalls.map(([, init]) => init?.method)).toEqual(
        suppress || method === undefined ? [] : [method],
      );
    },
  );
});

describe('drainOutbox event-resume (#3570)', () => {
  const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E5B';
  const origin = { principal: 'test:events', channel: 'api' } as const;
  const silentFetch = vi.fn(
    async () => new Response(null, { status: 204 }),
  ) as typeof fetch;

  function deps(
    f: ReturnType<typeof fixture>,
    sessionDocsForRuns = vi.fn(async () => []),
  ) {
    return {
      store: f.store,
      orchestrator: f.orchestrator,
      tokens,
      fetchImpl: silentFetch,
      routeAgentEvent: vi.fn(async () => ({})),
      sessionDocsForRuns,
      now: () => NOW,
    };
  }

  it('resumes an idle Work with the notice, continuing its own session', async () => {
    const f = fixture();
    const first = await requestedWithOrigin(f.orchestrator, origin, WORK_ID);
    await f.orchestrator.report(first.runId, { ok: true, summary: 'park' });
    await drainOutbox(deps(f));

    await f.orchestrator.queueEventResume(
      { workId: WORK_ID },
      {
        deliveryId: 'sub:ev-1',
        notice: '[lcars-event] github:run:o/r/1 completed',
      },
    );
    const sessionDocsForRuns = vi.fn(async () => [
      {
        sessionId: 'sess-1',
        source: 'issue-agent',
        agent: 'codex',
        intentId: first.runId,
        transcriptGcsUri: 'gs://bucket/runs/r1/codex/sess-1.jsonl',
        lastActivityAt: NOW,
      },
    ]);
    const result = await drainOutbox(
      deps(f, sessionDocsForRuns as unknown as ReturnType<typeof vi.fn>),
    );
    expect(result.failed).toEqual([]);
    const resumed = await f.store.readActiveRun({ workId: WORK_ID });
    expect(resumed).toMatchObject({
      requestSource: 'event',
      pipeline: 'codex',
      params: {
        mode: 'event',
        eventNotice: '[lcars-event] github:run:o/r/1 completed',
        resumeSessionId: 'sess-1',
        resumeTranscriptGcsUri: 'gs://bucket/runs/r1/codex/sess-1.jsonl',
      },
    });
    // Dispatched in the same drain, like any admitted run.
    expect(result.dispatched).toContain(resumed!.runId);
  });

  it('starts the run for a reply its settled run never accepted', async () => {
    const f = fixture();
    const first = await requestedWithOrigin(f.orchestrator, origin, WORK_ID);
    await drainOutbox(deps(f));
    await f.store.claimQueuedRun({
      pipelines: ['codex'],
      now: NOW,
      claimedBy: 'runner-1',
      claimedBySubject: 'google:executor',
      tokenHash: 'a'.repeat(64),
    });
    await f.orchestrator.renew(
      first.runId,
      'a'.repeat(64),
      true,
      undefined,
      undefined,
      'driver',
    );
    const queued = await f.orchestrator.queueReply(
      { workId: WORK_ID },
      {
        requestId: 'reply:c1',
        pipeline: 'codex',
        params: { mode: 'reply', reply: 'hi', replyPrincipal: 'p' },
      },
    );
    if (isRefusal(queued)) throw new Error(queued.reason);
    await f.orchestrator.report(first.runId, { ok: true, summary: 'park' });
    const result = await drainOutbox(deps(f));
    expect(result.failed).toEqual([]);
    const resumed = await f.store.readActiveRun({ workId: WORK_ID });
    expect(resumed).toMatchObject({ requestId: 'reply:c1' });
    expect(result.dispatched).toContain(resumed!.runId);
  });

  it('settles the entry while the Work is busy and resumes after the run settles', async () => {
    const f = fixture();
    const first = await requestedWithOrigin(f.orchestrator, origin, WORK_ID);
    await drainOutbox(deps(f));
    await f.orchestrator.queueEventResume(
      { workId: WORK_ID },
      { deliveryId: 'sub:ev-1', notice: 'notice' },
    );
    expect((await drainOutbox(deps(f))).failed).toEqual([]);
    expect((await f.store.readActiveRun({ workId: WORK_ID }))?.runId).toBe(
      first.runId,
    );

    await f.orchestrator.report(first.runId, { ok: true, summary: 'park' });
    expect((await drainOutbox(deps(f))).failed).toEqual([]);
    const resumed = await f.store.readActiveRun({ workId: WORK_ID });
    expect(resumed).toMatchObject({
      requestSource: 'event',
      params: { mode: 'event', eventNotice: 'notice' },
    });
    expect(resumed?.params?.['resumeSessionId']).toBeUndefined();
    // Nothing is left to resume.
    expect(
      (await f.store.readTask({ workId: WORK_ID }))?.task.eventResumes?.pending,
    ).toEqual([]);
  });
});

describe('drainOutbox Work agent events', () => {
  const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E5A';
  const origin = { principal: 'test:events', channel: 'api' } as const;
  const silentFetch = vi.fn(
    async () => new Response(null, { status: 204 }),
  ) as typeof fetch;

  async function parkedWork() {
    const { store, orchestrator } = fixture();
    const run = await requestedWithOrigin(orchestrator, origin, WORK_ID);
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });
    const revision = (await store.readTask({ workId: WORK_ID }))!.revision;
    return { store, orchestrator, run, revision };
  }

  it('routes needs-reply once when the Work parks, linking its console page', async () => {
    const { store, orchestrator, revision } = await parkedWork();
    const routeAgentEvent = vi.fn(async () => ({}));
    const deps = {
      store,
      orchestrator,
      tokens,
      fetchImpl: silentFetch,
      routeAgentEvent,
      now: () => NOW,
    };

    expect((await drainOutbox(deps)).failed).toEqual([]);
    expect(routeAgentEvent.mock.calls).toEqual([
      [
        {
          id: `work.${WORK_ID}.r${revision}`,
          key: `lcars:work:${WORK_ID}`,
          kind: 'needs-reply',
          occurredAt: NOW,
          detail: 'parked',
          link: `https://lcars.jlapenna.net/work/${WORK_ID}`,
        },
      ],
    ]);

    // Settled: a later drain does not route it again.
    await drainOutbox(deps);
    expect(routeAgentEvent).toHaveBeenCalledTimes(1);
  });

  it('retries a failed routing with the same event id after backoff', async () => {
    const { store, orchestrator, revision } = await parkedWork();
    const routeAgentEvent = vi
      .fn<(event: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('pubsub unavailable'))
      .mockResolvedValue({});
    const deps = {
      store,
      orchestrator,
      tokens,
      fetchImpl: silentFetch,
      routeAgentEvent,
    };

    const first = await drainOutbox({ ...deps, now: () => NOW });
    expect(first.failed).toEqual([
      {
        entryId: `agent-event/work.${WORK_ID}.r${revision}`,
        error: 'pubsub unavailable',
      },
    ]);
    // Backing off: not retried until the backoff has passed.
    await drainOutbox({ ...deps, now: () => NOW });
    expect(routeAgentEvent).toHaveBeenCalledTimes(1);

    const later = new Date(Date.parse(NOW) + 5 * 60_000).toISOString();
    expect((await drainOutbox({ ...deps, now: () => later })).failed).toEqual(
      [],
    );
    expect(routeAgentEvent.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ id: `work.${WORK_ID}.r${revision}` }),
      expect.objectContaining({ id: `work.${WORK_ID}.r${revision}` }),
    ]);
    await drainOutbox({ ...deps, now: () => later });
    expect(routeAgentEvent).toHaveBeenCalledTimes(2);
  });

  it('routes the reopening state and the terminal done of a replied Work', async () => {
    const { store, orchestrator } = await parkedWork();
    const routeAgentEvent = vi.fn(async () => ({}));
    const deps = {
      store,
      orchestrator,
      tokens,
      fetchImpl: silentFetch,
      routeAgentEvent,
      now: () => NOW,
    };
    await drainOutbox(deps);
    const reply = await orchestrator.request({
      taskId: { workId: WORK_ID },
      requestId: 'reply-1',
      pipeline: 'codex',
    });
    if (isRefusal(reply)) throw new Error(reply.reason);
    await drainOutbox(deps);
    await orchestrator.report(decidedRun(reply).runId, { ok: false });
    await drainOutbox(deps);

    expect(
      routeAgentEvent.mock.calls.map(([event]) => [
        (event as { kind: string }).kind,
        (event as { detail: string }).detail,
      ]),
    ).toEqual([
      ['needs-reply', 'parked'],
      ['state', 'running'],
      ['done', 'failed'],
    ]);
  });

  it('retires an entry without a Work state instead of retrying it', async () => {
    const { store, orchestrator, run } = await parkedWork();
    const versioned = (await store.readTask({ workId: WORK_ID }))!;
    await store.apply({
      decision: {
        task: versioned.task,
        outbox: [
          {
            entryId: `agent-event/work.${WORK_ID}.r99`,
            kind: 'agent-event',
            task: { workId: WORK_ID },
            runId: run.runId,
            state: 'pending',
            attempts: 0,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
      expectedRevision: versioned.revision,
    });
    const routeAgentEvent = vi.fn(async () => ({}));

    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl: silentFetch,
      routeAgentEvent,
      now: () => NOW,
    });

    expect(routeAgentEvent.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ kind: 'needs-reply' }),
    ]);
    const records = await store.readLifecycleMetricRecords({
      since: NOW,
      until: NOW,
    });
    expect(
      records.outstandingOutbox.filter(
        (entry) => entry.entryId === `agent-event/work.${WORK_ID}.r99`,
      ),
    ).toEqual([expect.objectContaining({ state: 'failed' })]);
  });
});

describe('outcome comment refusals', () => {
  const outstanding = async (store: MemoryStore, runId: string) =>
    (
      await store.readLifecycleMetricRecords({ since: NOW, until: NOW })
    ).outstandingOutbox.filter((entry) => entry.runId === runId);

  it.each([
    [
      '403 without a rate limit',
      403,
      {},
      'Resource not accessible by integration',
    ],
    ['404', 404, {}, 'Not Found'],
    ['422', 422, {}, 'Unprocessable Entity'],
  ])(
    'retires a %s at once instead of retrying it for days (#3699)',
    async (_name, status, headers, body) => {
      const { store, orchestrator } = fixture();
      const run = await requested(orchestrator);
      await orchestrator.report(run.runId, {
        ok: false,
        summary: 'agent-failed',
      });
      const fetchImpl = vi.fn(
        async () => new Response(body, { status, headers }),
      ) as typeof fetch;

      const result = await drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl,
        now: () => NOW,
      });
      expect(result.failed).toEqual([
        expect.objectContaining({ error: `issue comment returned ${status}` }),
      ]);
      expect(await outstanding(store, run.runId)).toEqual([
        expect.objectContaining({ kind: 'report-outcome', state: 'failed' }),
      ]);
    },
  );

  it.each([
    ['retry-after', { 'retry-after': '60' }, 'slow down'],
    ['an exhausted quota', { 'x-ratelimit-remaining': '0' }, 'quota'],
    ['a secondary rate limit', {}, 'You have exceeded a secondary rate limit'],
    [
      'the legacy abuse throttle',
      {},
      'You have triggered an abuse detection mechanism.',
    ],
  ])('keeps retrying a 403 carrying %s', async (_name, headers, body) => {
    const { store, orchestrator } = fixture();
    const run = await requested(orchestrator);
    await orchestrator.report(run.runId, {
      ok: false,
      summary: 'agent-failed',
    });
    const fetchImpl = vi.fn(
      async () => new Response(body, { status: 403, headers }),
    ) as typeof fetch;

    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
      now: () => NOW,
    });
    expect(await outstanding(store, run.runId)).toEqual([
      expect.objectContaining({ kind: 'report-outcome', state: 'pending' }),
    ]);
  });
});

describe('outcomeCommentBody', () => {
  it('says nothing for a review the Console refused as superseded', () => {
    expect(
      outcomeCommentBody(
        run({
          params: { mode: 'review', reviewHead: 'a'.repeat(40) },
          reviewSuperseded: { head: 'b'.repeat(40), observedAt: NOW },
          result: { ok: false, summary: 'review-superseded' },
        }),
      ),
    ).toBeUndefined();
    // A provider stop keeps its summary for the cooldown, and stays quiet.
    expect(
      outcomeCommentBody(
        run({
          params: { mode: 'review', reviewHead: 'a'.repeat(40) },
          reviewSuperseded: { head: 'b'.repeat(40), observedAt: NOW },
          result: { ok: false, summary: 'provider-limit' },
        }),
      ),
    ).toBeUndefined();
    expect(
      outcomeCommentBody(
        run({
          params: { mode: 'review', reviewHead: 'a'.repeat(40) },
          result: { ok: false, summary: 'no-deliverable' },
        }),
      ),
    ).toContain('Review run failed.');
  });
  it('says an exhausted review is waiting for quota and when it retries (#3300)', () => {
    const limited = run({
      runId: `${TASK.repo}#${TASK.issue}/r2`,
      pipeline: 'codex',
      result: { ok: false, summary: 'provider-limit' },
    });
    const waiting = run({
      runId: `${TASK.repo}#${TASK.issue}/r3`,
      state: 'pending',
      providerFallback: {
        principal: 'github:pr-review',
        allowedPipelines: ['codex'],
        attemptedPipelines: ['claude'],
        originalRunId: `${TASK.repo}#${TASK.issue}/r1`,
        fromRunId: limited.runId,
        trigger: {
          reason: 'provider-limit',
          failureRunId: limited.runId,
          limitedPipeline: 'codex',
        },
        providerWait: {
          attempt: 1,
          afterRunId: limited.runId,
          retryAt: '2026-11-11T06:48:00.000Z',
        },
      },
    });
    const body = outcomeCommentBody(limited, waiting);
    expect(body).toContain(
      `waiting for provider quota and retries automatically as run ${waiting.runId} on claude no earlier than 2026-11-11T06:48:00.000Z (wait 1 of 7)`,
    );
    expect(body).toMatch(/^⏳ Run \S+ stopped on a provider limit\./u);
    expect(body).not.toContain('failed.');
    expect(body).not.toContain('re-request manually');
    expect(body).not.toContain('fresh fallback attempt');
  });
  it('identifies a created fresh fallback instead of requesting a manual retry', () => {
    const original = run({ result: { ok: false, summary: 'provider-limit' } });
    const successor = run({
      runId: `${TASK.repo}#${TASK.issue}/r2`,
      pipeline: 'codex',
      state: 'running',
      providerFallback: {
        principal: 'user:operator',
        allowedPipelines: ['codex'],
        attemptedPipelines: ['claude', 'codex'],
        originalRunId: original.runId,
        fromRunId: original.runId,
        trigger: {
          reason: 'provider-limit',
          failureRunId: original.runId,
          limitedPipeline: 'claude',
        },
      },
    });
    const body = outcomeCommentBody(
      original,
      successor,
      run({
        runId: `${TASK.repo}#${TASK.issue}/r3`,
      }),
    );
    expect(body).toContain(
      `fresh fallback attempt ${successor.runId} on codex`,
    );
    expect(body).not.toContain('re-request manually');
    expect(body).not.toContain('A newer request already exists');
    expect(
      outcomeCommentBody({
        ...successor,
        state: 'finished',
        result: { ok: true },
      }),
    ).toContain(`triggering failure: ${original.runId}`);
  });
  it('reports an automatic retry successor for a pre-provider runner-failed run instead of asking for a manual re-request', () => {
    const failed = run({
      runId: `${TASK.repo}#${TASK.issue}/r1`,
      pipeline: 'codex',
      result: { ok: false, summary: 'runner-failed' },
    });
    const retry = run({
      runId: `${TASK.repo}#${TASK.issue}/r2`,
      pipeline: 'codex',
      state: 'pending',
      requestSource: 'auto-retry',
      requestId: `retry:${failed.runId}`,
    });
    const body = outcomeCommentBody(failed, undefined, retry);
    expect(body).toContain(
      `Retrying automatically as run ${retry.runId} on codex; no re-request is needed.`,
    );
    expect(body).not.toContain('No auto-retry will follow');
    expect(body).not.toContain('A newer request already exists');
  });

  it('includes the agent final message on a parked run', () => {
    const body = outcomeCommentBody(
      run({
        state: 'finished',
        result: {
          ok: true,
          summary: 'park',
          message: 'Which database should I use?',
        },
      }),
    );
    expect(body).toContain('Which database should I use?');
    expect(body).toContain('Parked');
  });

  it('is unchanged for a parked run that reported no message', () => {
    const body = outcomeCommentBody(
      run({ state: 'finished', result: { ok: true, summary: 'park' } }),
    );
    expect(body).toContain("see this run's own comment above");
  });

  it.each(['review', 'comment', 'no-op'] as const)(
    'suppresses the redundant finished comment when a succeeded %s run already posted on the anchor',
    (summary) => {
      const ref =
        summary === 'review'
          ? 'https://github.com/octo/example/pull/7#pullrequestreview-100'
          : 'https://github.com/octo/example/pull/7#issuecomment-100';
      expect(
        outcomeCommentBody(
          run({
            state: 'finished',
            result: { ok: true, summary, ref },
            providerFallback: {
              principal: 'github:pr-review',
              allowedPipelines: ['claude'],
              attemptedPipelines: ['codex', 'claude'],
              originalRunId: `${TASK.repo}#${TASK.issue}/r1`,
              fromRunId: `${TASK.repo}#${TASK.issue}/r1`,
              trigger: {
                reason: 'provider-limit',
                failureRunId: `${TASK.repo}#${TASK.issue}/r1`,
                limitedPipeline: 'codex',
              },
            },
          }),
        ),
      ).toBeUndefined();
    },
  );

  it.each(['pull-request', 'merged-deliverable'] as const)(
    'suppresses the redundant finished comment when a succeeded %s run targets the same PR anchor',
    (summary) => {
      expect(
        outcomeCommentBody(
          run({
            state: 'finished',
            result: {
              ok: true,
              summary,
              ref: `https://github.com/${TASK.repo}/pull/${TASK.issue}`,
            },
            providerFallback: {
              principal: 'github:pr-qualification',
              allowedPipelines: ['codex'],
              attemptedPipelines: ['claude', 'codex'],
              originalRunId: `${TASK.repo}#${TASK.issue}/r1`,
              fromRunId: `${TASK.repo}#${TASK.issue}/r1`,
              trigger: {
                reason: 'provider-cooldown',
                failureRunId: `${TASK.repo}#${TASK.issue}/r1`,
                limitedPipeline: 'claude',
              },
            },
          }),
        ),
      ).toBeUndefined();
    },
  );

  it.each(['pull-request', 'merged-deliverable'] as const)(
    'still posts the finished comment when a succeeded %s run links a separate PR',
    (summary) => {
      const body = outcomeCommentBody(
        run({
          state: 'finished',
          result: {
            ok: true,
            summary,
            ref: 'https://github.com/octo/example/pull/42',
          },
        }),
      );
      expect(body).toContain(`✅ Run ${TASK.repo}#${TASK.issue}/r1 finished.`);
      expect(body).toContain('https://github.com/octo/example/pull/42');
    },
  );

  it('still skips the redundant comment during drainOutbox while clearing status:needs-human', async () => {
    for (const [summary, ref] of [
      [
        'review',
        'https://github.com/octo/example/pull/7#pullrequestreview-100',
      ],
      ['comment', 'https://github.com/octo/example/pull/7#issuecomment-100'],
      ['no-op', 'https://github.com/octo/example/pull/7#issuecomment-100'],
      ['pull-request', 'https://github.com/octo/example/pull/7'],
    ] as const) {
      const { store, orchestrator } = fixture();
      const finished = await requested(orchestrator);
      await orchestrator.report(finished.runId, {
        ok: true,
        summary,
        ref,
      });
      const calls: { url: string; method: string }[] = [];
      const fetchImpl = vi.fn(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(url), method: init?.method ?? 'GET' });
          return new Response(null, { status: 200 });
        },
      ) as typeof fetch;

      const result = await drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl,
        now: () => NOW,
      });

      expect(result.failed).toEqual([]);
      expect(result.reported).toEqual([finished.runId]);
      expect(calls.some((call) => call.url.endsWith('/comments'))).toBe(false);
      expect(calls).toContainEqual({
        url: 'https://api.github.com/repos/octo/example/issues/7/labels/status%3Aneeds-human',
        method: 'DELETE',
      });
    }
  });

  it('preserves status:needs-human when a mode=review run succeeds while a non-review park remains unresolved', async () => {
    const { store, orchestrator } = fixture();
    const requestRun = async (
      requestId: string,
      pipeline: string,
      params: Record<string, string>,
    ) => {
      const outcome = await orchestrator.request({
        taskId: TASK,
        requestId,
        pipeline,
        params,
        work: {
          origin: { principal: 'test:orchestrator-dispatch', channel: 'api' },
          spec: {
            title: 'Dispatch test work',
            description: 'Current Work payload for the dispatch test.',
            pipeline,
            target: { repo: TASK.repo },
          },
        },
      });
      if (isRefusal(outcome)) {
        throw new Error(`unexpected refusal: ${outcome.reason}`);
      }
      return decidedRun(outcome);
    };

    const parked = await requestRun('req-impl-park', 'claude', {
      mode: 'implement',
    });
    await orchestrator.report(parked.runId, {
      ok: true,
      summary: 'park',
      ref: 'https://github.com/octo/example/pull/7#issuecomment-201',
    });

    const failedRetry = await requestRun('req-impl-fail', 'claude', {
      mode: 'implement',
    });
    await orchestrator.report(failedRetry.runId, {
      ok: false,
      summary: 'provider-limit',
    });

    const reviewRun = await requestRun('req-review-ok', 'codex', {
      mode: 'review',
    });
    await orchestrator.report(reviewRun.runId, {
      ok: true,
      summary: 'review',
      ref: 'https://github.com/octo/example/pull/7#pullrequestreview-202',
    });

    const calls: { url: string; method: string }[] = [];
    const fetchImpl = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        return new Response(
          JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
          {
            status:
              String(url).endsWith('/comments') ||
              String(url).endsWith('/reactions') ||
              String(url).endsWith('/assignees')
                ? 201
                : 200,
          },
        );
      },
    ) as typeof fetch;

    const drained = await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
      now: () => NOW,
    });
    expect(drained.failed).toEqual([]);
    expect(calls).toContainEqual({
      url: 'https://api.github.com/repos/octo/example/issues/7/labels',
      method: 'POST',
    });
    expect(calls).not.toContainEqual({
      url: 'https://api.github.com/repos/octo/example/issues/7/labels/status%3Aneeds-human',
      method: 'DELETE',
    });

    // A subsequent successful non-review hand-back run DOES clear status:needs-human.
    calls.length = 0;
    const replyRun = await requestRun('req-reply-ok', 'claude', {
      mode: 'reply',
    });
    await orchestrator.report(replyRun.runId, {
      ok: true,
      summary: 'pull-request',
      ref: 'https://github.com/octo/example/pull/7',
    });
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      fetchImpl,
      now: () => NOW,
    });
    expect(calls).toContainEqual({
      url: 'https://api.github.com/repos/octo/example/issues/7/labels/status%3Aneeds-human',
      method: 'DELETE',
    });
  });
});

describe('delayed failure outcome advice', () => {
  it('names the highest valid generation from unordered authoritative history', async () => {
    const { store, orchestrator } = fixture();
    const original = await requested(orchestrator);
    await orchestrator.report(original.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    vi.spyOn(store, 'listRuns').mockResolvedValue([
      run({ runId: `${TASK.repo}#${TASK.issue}/r10` }),
      run({ runId: `${TASK.repo}#${TASK.issue}/r9007199254740993` }),
      run({ runId: `${TASK.repo}#${TASK.issue}/missing` }),
      original,
      run({ runId: `${TASK.repo}#${TASK.issue}/r2` }),
    ]);
    const comments: string[] = [];
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      now: () => NOW,
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith('/comments'))
          comments.push(JSON.parse(String(init?.body)).body);
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(`run ${TASK.repo}#${TASK.issue}/r10`);
    expect(comments[0]).not.toContain('/r2');
    expect(comments[0]).not.toContain('/r9007199254740993');
    expect(comments[0]).not.toContain('/missing');
    expect(comments[0]).not.toContain('re-request manually');
  });
  it('delivers direct fallback identity ahead of generic newer-request advice', async () => {
    const store = new MemoryStore();
    const orchestrator = new Orchestrator(
      store,
      { now: () => NOW },
      {
        pipelines: ['claude', 'codex'],
        allowedPipelines: () => ['claude', 'codex'],
      },
    );
    const admitted = await orchestrator.request({
      taskId: TASK,
      requestId: 'with-fallback',
      pipeline: 'claude',
      work: { spec: { title: 'Explicit fallback delivery' } },
      providerFallback: {
        principal: 'user:operator',
        allowedPipelines: ['codex'],
      },
    });
    if (isRefusal(admitted)) throw new Error(admitted.reason);
    const original = decidedRun(admitted);
    await orchestrator.report(original.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    const successor = await store.readActiveRun(TASK);
    expect(successor).toBeDefined();
    const comments: string[] = [];
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      now: () => NOW,
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith('/comments'))
          comments.push(JSON.parse(String(init?.body)).body);
        return new Response(
          JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
          { status: 201 },
        );
      }) as typeof fetch,
    });
    const historical = comments.find((body) =>
      body.startsWith(`❌ Run ${original.runId} failed.`),
    );
    expect(historical).toContain(
      `fresh fallback attempt ${successor?.runId} on codex`,
    );
    expect(historical).toContain(`Original intent: ${original.runId}`);
    expect(historical).not.toContain('re-request manually');
    expect(historical).not.toContain('A newer request already exists');
  });
  it('retries the same report after a failed history read instead of posting unqualified advice', async () => {
    const { store, orchestrator } = fixture();
    const original = await requested(orchestrator);
    await orchestrator.report(original.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    const next = await orchestrator.request({
      taskId: TASK,
      requestId: 'manual-next',
      pipeline: 'claude',
    });
    if (isRefusal(next)) throw new Error(next.reason);
    const newer = decidedRun(next);
    const history = vi
      .spyOn(store, 'listRuns')
      .mockRejectedValueOnce(new Error('history unavailable'));
    const comments: string[] = [];
    const deps = {
      store,
      orchestrator,
      tokens,
      now: () => NOW,
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith('/comments'))
          comments.push(JSON.parse(String(init?.body)).body);
        return new Response(
          JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
          { status: 201 },
        );
      }) as typeof fetch,
    };
    const failed = await drainOutbox(deps);
    expect(failed.reported).not.toContain(original.runId);
    expect(failed.failed).toEqual([
      expect.objectContaining({ error: 'history unavailable' }),
    ]);
    expect(comments).toEqual([]);
    history.mockRestore();
    const retried = await drainOutbox({
      ...deps,
      now: () => '2026-08-29T12:01:01.000Z',
    });
    expect(retried.reported).toContain(original.runId);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(original.runId);
    expect(comments[0]).toContain(newer.runId);
    expect(comments[0]).not.toContain('re-request manually');
  });
  it.each(['pending', 'running', 'finished', 'canceled'] as const)(
    'names an already requested newer %s run instead of requesting another retry',
    async (newerState) => {
      const { store, orchestrator } = fixture();
      const original = await requested(orchestrator);
      await orchestrator.report(original.runId, {
        ok: false,
        summary: 'provider-limit',
      });
      const next = await orchestrator.request({
        taskId: TASK,
        requestId: 'manual-next',
        pipeline: 'claude',
      });
      if (isRefusal(next)) throw new Error(next.reason);
      const newer = decidedRun(next);
      if (newerState === 'running')
        await orchestrator.confirmDispatch(newer.runId);
      if (newerState === 'finished')
        await orchestrator.report(newer.runId, {
          ok: true,
          summary: 'resolved',
        });
      if (newerState === 'canceled') await orchestrator.cancel(newer.runId);
      const comments: string[] = [];
      const result = await drainOutbox({
        store,
        orchestrator,
        tokens,
        now: () => NOW,
        fetchImpl: (async (url, init) => {
          if (String(url).endsWith('/comments'))
            comments.push(JSON.parse(String(init?.body)).body);
          return new Response(
            JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
            { status: 201 },
          );
        }) as typeof fetch,
      });
      expect(result.reported).toContain(original.runId);
      const historical = comments.find((body) =>
        body.startsWith(`❌ Run ${original.runId} failed.`),
      );
      expect(historical).toContain('provider-limit');
      expect(historical).toContain(newer.runId);
      expect(historical).toContain(newerState);
      expect(historical).not.toContain('re-request manually');
    },
  );
  it('retains manual retry guidance when no newer request exists', async () => {
    const { store, orchestrator } = fixture();
    const original = await requested(orchestrator);
    await orchestrator.report(original.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    const comments: string[] = [];
    await drainOutbox({
      store,
      orchestrator,
      tokens,
      now: () => NOW,
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith('/comments'))
          comments.push(JSON.parse(String(init?.body)).body);
        return new Response(
          JSON.stringify({ assignees: [{ login: 'agent-lcars-bot' }] }),
          { status: 201 },
        );
      }) as typeof fetch,
    });
    expect(comments.find((body) => body.includes(original.runId))).toContain(
      're-request manually',
    );
  });
});

describe('native delivery finalization reuses terminal outcome', () => {
  const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E4H';
  const HEAD = 'a'.repeat(40),
    MERGE = 'b'.repeat(40);
  afterEach(() => vi.unstubAllEnvs());
  async function reported(state: 'waiting' | 'complete' = 'waiting') {
    vi.stubEnv(
      'AGENT_LCARS_OUTCOME_WEBHOOKS',
      JSON.stringify({
        slack: { url: 'https://bot.example/outcome', audience: 'bot' },
      }),
    );
    const f = fixture();
    const run = await requestedWithOrigin(
      f.orchestrator,
      { principal: 'test:delivery', channel: 'slack', thread: 'thread' },
      WORK_ID,
    );
    const original = {
      ok: true,
      summary: 'pull-request',
      ref: 'https://github.com/octo/example/pull/12',
      message: 'Published ready PR',
    };
    const decision = await f.orchestrator.report(
      run.runId,
      original,
      undefined,
      undefined,
      {
        runId: run.runId,
        repo: 'octo/example',
        number: 12,
        baseRef: 'main',
        head: HEAD,
        state,
        ...(state === 'complete' ? { mergeCommit: MERGE } : {}),
        observedAt: NOW,
      },
    );
    const fetchImpl = vi.fn(
      async () => new Response(null, { status: 204 }),
    ) as unknown as typeof fetch;
    const deliver = vi.fn(
      async (_target: OutcomeWebhookTarget, _payload: OutcomeWebhookPayload) =>
        undefined,
    );
    const deps = {
      ...f,
      tokens,
      fetchImpl,
      deliverOutcomeWebhook: deliver,
      now: () => NOW,
    };
    if (isRefusal(decision)) throw new Error(decision.reason);
    return { ...f, run, original, fetchImpl, deliver, deps, decision };
  }
  async function waiting() {
    const f = await reported();
    await drainOutbox(f.deps);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledOnce();
    expect(f.deliver.mock.calls[0]?.[1]).not.toHaveProperty('eventId');
    return f;
  }
  it('emits one distinct final native event after none runtime gating, preserving the original result', async () => {
    const f = await waiting();
    const landing = await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => false,
    );
    expect(isRefusal(landing)).toBe(false);
    const final = await drainOutbox(f.deps);
    expect(final.reported).toEqual([f.run.runId]);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.deliver.mock.calls[1]?.[1]).toMatchObject({
      eventId: `delivery-outcome/${f.run.runId}`,
      deliveryStage: 'complete',
      runId: f.run.runId,
    });
    expect((await f.store.readRun(f.run.runId))?.result).toEqual(f.original);
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => false,
    );
    await drainOutbox(f.deps);
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it('emits one distinct final native event on merge, preserving the original result', async () => {
    const f = await waiting();
    const landing = await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => false,
    );
    expect(isRefusal(landing)).toBe(false);

    const final = await drainOutbox(f.deps);
    expect(final.reported).toEqual([f.run.runId]);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.deliver.mock.calls[1]?.[1]).toMatchObject({
      eventId: `delivery-outcome/${f.run.runId}`,
      deliveryStage: 'complete',
      runId: f.run.runId,
    });
    expect((await f.store.readRun(f.run.runId))?.result).toEqual(f.original);
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => false,
    );
    await drainOutbox(f.deps);
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('retries final delivery with the same event identity without replaying the settled execution event', async () => {
    const f = await waiting();
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => false,
    );
    f.deliver.mockRejectedValueOnce(new Error('lost response'));
    expect((await drainOutbox(f.deps)).failed).toHaveLength(1);
    const retry = { ...f.deps, now: () => '2026-08-29T12:02:00.000Z' };
    expect((await drainOutbox(retry)).reported).toEqual([f.run.runId]);
    expect(f.deliver).toHaveBeenCalledTimes(3);
    const attempts = f.deliver.mock.calls.slice(1).map((call) => call[1]);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0]).toMatchObject({
      eventId: `delivery-outcome/${f.run.runId}`,
      deliveryStage: 'complete',
    });
    expect((await f.store.readRun(f.run.runId))?.result).toEqual(f.original);
    await drainOutbox(retry);
    expect(f.deliver).toHaveBeenCalledTimes(3);
  });
  it('immediate native complete delivery emits one final marker', async () => {
    const f = await reported('complete');
    expect(f.decision.outbox.map((entry) => entry.entryId)).toContain(
      `outcome/${f.run.runId}`,
    );
    expect(f.decision.outbox.map((entry) => entry.entryId)).toContain(
      `delivery-outcome/${f.run.runId}`,
    );
    await drainOutbox(f.deps);
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.deliver.mock.calls[0]?.[1]).not.toHaveProperty('eventId');
    expect(f.deliver.mock.calls[1]?.[1]).toMatchObject({
      eventId: `delivery-outcome/${f.run.runId}`,
      deliveryStage: 'complete',
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    await drainOutbox(f.deps);
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('closed native monitor retires before any GitHub read and preserves accepted execution', async () => {
    const f = await waiting();
    expect(isRefusal(await f.orchestrator.close(f.run.task))).toBe(false);
    expect(
      (await drainOutbox({ ...f.deps, now: () => '2026-08-29T12:01:00.000Z' }))
        .failed,
    ).toEqual([]);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledOnce();
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    const pending = await f.store.claimPendingOutbox({
      now: '2026-08-29T12:10:00.000Z',
      leaseExpiresAt: '2026-08-29T12:11:00.000Z',
      limit: 20,
    });
    expect(pending.some((entry) => entry.kind === 'monitor-delivery')).toBe(
      false,
    );
  });
  it('closed native monitor rejects closure racing the actual GitHub evidence read', async () => {
    const f = await waiting();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/pulls/12')) {
        const closed = await f.orchestrator.close(f.run.task);
        if (isRefusal(closed)) throw new Error(closed.reason);
        return Response.json({
          number: 12,
          body: `<!-- attempt-claim:g1:${f.run.runId} -->`,
          state: 'closed',
          draft: false,
          head: { sha: HEAD },
          base: { ref: 'main' },
          user: { login: 'author' },
          merged: true,
          merge_commit_sha: MERGE,
          auto_merge: null,
        });
      }
      throw new Error(`Unexpected evidence request ${url}`);
    });
    expect(
      (
        await drainOutbox({
          ...f.deps,
          fetchImpl,
          now: () => '2026-08-29T12:01:00.000Z',
        })
      ).failed,
    ).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const task = (await f.store.readTask(f.run.task))!.task;
    expect(task.closedAt).toBe(NOW);
    expect(task.delivery).toMatchObject({ head: HEAD, state: 'waiting' });
    expect(task.runCount).toBe(1);
    expect(f.deliver).toHaveBeenCalledOnce();
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    const pending = await f.store.claimPendingOutbox({
      now: '2026-08-29T12:10:00.000Z',
      leaseExpiresAt: '2026-08-29T12:11:00.000Z',
      limit: 20,
    });
    expect(
      pending.some(
        (entry) =>
          entry.kind === 'monitor-delivery' ||
          entry.entryId.startsWith('delivery-outcome/'),
      ),
    ).toBe(false);
  });
  /** An open, draft PR carrying the run's attempt claim: `observeGithubDelivery`
   *  reports `waiting` from the PR read alone, no further GitHub calls. */
  function openDraftPr(runId: string) {
    return Response.json({
      number: 12,
      body: `<!-- attempt-claim:g1:${runId} -->`,
      state: 'open',
      draft: true,
      head: { sha: HEAD },
      base: { ref: 'main' },
      user: { login: 'author' },
      merged: false,
      merge_commit_sha: null,
      auto_merge: null,
    });
  }
  const HOUR = 60 * 60_000;
  // `reportResult` mints the monitor due one minute after the report.
  const DUE = 60_000;
  const at = (offsetMs: number) =>
    new Date(Date.parse(NOW) + offsetMs).toISOString();
  async function pendingMonitors(
    store: MemoryStore,
    now: string,
  ): Promise<{ entryId: string; firstFailedAt?: string }[]> {
    const claimed = await store.claimPendingOutbox({
      now,
      leaseExpiresAt: new Date(Date.parse(now) + 60_000).toISOString(),
      limit: 20,
    });
    const monitors = claimed.filter(
      (entry) => entry.kind === 'monitor-delivery',
    );
    // Hand the leases straight back so the next drain can claim them again.
    for (const entry of claimed)
      await store.settleOutbox({
        entryId: entry.entryId,
        claimId: entry.claimId,
        state: 'pending',
        now,
      });
    return monitors.map(({ entryId, firstFailedAt }) => ({
      entryId,
      ...(firstFailedAt === undefined ? {} : { firstFailedAt }),
    }));
  }
  it('a readable PR that stays waiting is re-observed on the fallback clock and never retires', async () => {
    const f = await waiting();
    const fetchImpl = vi.fn(async () => openDraftPr(f.run.runId));
    const deps = { ...f.deps, fetchImpl };
    for (const [index, offset] of [
      0,
      HOUR + 1,
      2 * HOUR + 2,
      80 * HOUR,
      200 * HOUR,
    ].entries()) {
      const drained = await drainOutbox({
        ...deps,
        now: () => at(DUE + offset),
      });
      expect(drained.failed).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(index + 1);
      // Released `pending` for an hour, not `failed`, and carrying no
      // failure clock that could ever reach `OUTBOX_RETIRE_AFTER_MS`.
      expect(await pendingMonitors(f.store, at(DUE + offset + 60_000))).toEqual(
        [],
      );
      expect(await pendingMonitors(f.store, at(DUE + offset + HOUR))).toEqual([
        { entryId: `delivery/${f.run.runId}` },
      ]);
    }
    expect((await f.store.readTask(f.run.task))!.task.delivery).toMatchObject({
      state: 'waiting',
    });
  });
  it('defers GitHub reads on the one-minute clock while a correction run is active and completes the item once the PR merges', async () => {
    const f = await waiting();
    const corrDecision = await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'correction', head: HEAD, reason: 'conflict with main' },
      () => true,
    );
    if (isRefusal(corrDecision)) throw new Error(corrDecision.reason);
    const correction = corrDecision.additionalRuns![0]!;

    // A merge webhook wakes the monitor while `correction` still holds activeRunId.
    const fetchImpl = vi.fn(async () =>
      Response.json({
        number: 12,
        body: `<!-- attempt-claim:g1:${f.run.runId} -->`,
        state: 'closed',
        draft: false,
        head: { sha: HEAD },
        base: { ref: 'main' },
        user: { login: 'author' },
        merged: true,
        merge_commit_sha: MERGE,
        auto_merge: null,
      }),
    );
    await drainOutbox({ ...f.deps, fetchImpl, now: () => at(DUE) });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await pendingMonitors(f.store, at(DUE + 30_000))).toEqual([]);
    expect(await pendingMonitors(f.store, at(DUE + 60_000))).toEqual([
      { entryId: `delivery/${f.run.runId}` },
    ]);

    // Even if the correction settles failed, observing the merged PR completes the item.
    await f.orchestrator.confirmDispatch(correction.runId);
    expect(
      isRefusal(
        await f.orchestrator.report(correction.runId, {
          ok: false,
          summary: 'completion-callback-failed',
          message: 'Completion rejected (HTTP 409).',
        }),
      ),
    ).toBe(false);
    await drainOutbox({ ...f.deps, fetchImpl, now: () => at(DUE + 60_000) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const settledTask = (await f.store.readTask(f.run.task))!.task;
    expect(settledTask.delivery).toMatchObject({
      runId: f.run.runId,
      correctionRunId: correction.runId,
      state: 'complete',
      mergeCommit: MERGE,
    });
    expect(
      deriveItemState(settledTask, await f.store.listRuns(f.run.task)),
    ).toBe('done');
  });
  it('an unreadable PR backs off like any other failing entry and retires after the 72-hour budget', async () => {
    const f = await waiting();
    const fetchImpl = vi.fn(
      async () => new Response('upstream unavailable', { status: 502 }),
    );
    const deps = { ...f.deps, fetchImpl };
    const entryId = `delivery/${f.run.runId}`;

    const first = await drainOutbox({ ...deps, now: () => at(DUE) });
    expect(first.failed).toEqual([
      { entryId, error: 'Delivery read refused (502)' },
    ]);
    // Backed off one minute, with the failure clock started.
    expect(await pendingMonitors(f.store, at(DUE + 30_000))).toEqual([]);
    expect(await pendingMonitors(f.store, at(DUE + 60_000))).toEqual([
      { entryId, firstFailedAt: at(DUE) },
    ]);

    // Still failing inside the budget: released again, never `failed`.
    const inside = await drainOutbox({
      ...deps,
      now: () => at(DUE + 71 * HOUR),
    });
    expect(inside.failed).toHaveLength(1);
    expect(await pendingMonitors(f.store, at(DUE + 72 * HOUR))).toEqual([
      { entryId, firstFailedAt: at(DUE) },
    ]);

    // Past the budget: retired, exactly like a report that GitHub kept
    // refusing, instead of polling an unreadable PR forever.
    const retired = await drainOutbox({
      ...deps,
      now: () => at(DUE + 72 * HOUR),
    });
    expect(retired.failed).toHaveLength(1);
    expect(await pendingMonitors(f.store, at(DUE + 500 * HOUR))).toEqual([]);
    // 3 outbox drain attempts × (1 initial + 2 Octokit GET retries on 502)
    expect(fetchImpl).toHaveBeenCalledTimes(9);
    // Retirement is the outbox entry's alone: the binding still records the
    // unmerged PR for a human to resolve.
    expect((await f.store.readTask(f.run.task))!.task.delivery).toMatchObject({
      state: 'waiting',
      runId: f.run.runId,
    });
  });
  it('a successful observation after failures forgets the failure clock', async () => {
    const f = await waiting();
    let fail = true;
    const fetchImpl = vi.fn(async () =>
      fail ? new Response(null, { status: 503 }) : openDraftPr(f.run.runId),
    );
    const deps = { ...f.deps, fetchImpl };
    const entryId = `delivery/${f.run.runId}`;

    expect((await drainOutbox({ ...deps, now: () => at(DUE) })).failed).toEqual(
      [{ entryId, error: 'Delivery read refused (503)' }],
    );
    fail = false;
    expect(
      (await drainOutbox({ ...deps, now: () => at(DUE + 60_000) })).failed,
    ).toEqual([]);
    expect(await pendingMonitors(f.store, at(DUE + 60_000 + HOUR))).toEqual([
      { entryId },
    ]);
  });
  async function laterPark(f: Awaited<ReturnType<typeof waiting>>, ok = true) {
    const request = await f.orchestrator.request({
      taskId: f.run.task,
      requestId: 'later-reply',
      pipeline: 'claude',
      params: { mode: 'reply', replyPrincipal: 'user:operator' },
    });
    if (isRefusal(request)) throw new Error(request.reason);
    const later = decidedRun(request);
    await f.orchestrator.confirmDispatch(later.runId);
    const outcome = await f.orchestrator.report(later.runId, {
      ok,
      summary: ok ? 'park' : 'failed',
    });
    if (isRefusal(outcome)) throw new Error(outcome.reason);
    return later;
  }
  it('closed native final delivery is suppressed while the later execution outcome remains', async () => {
    const f = await waiting();
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => true,
    );
    const later = await laterPark(f);
    expect(isRefusal(await f.orchestrator.close(f.run.task))).toBe(false);
    await drainOutbox(f.deps);
    expect(
      f.deliver.mock.calls
        .map((call) => call[1])
        .filter((payload) => payload.deliveryStage === 'complete'),
    ).toEqual([]);
    expect(f.deliver.mock.calls.at(-1)?.[1]).toMatchObject({
      runId: later.runId,
      parked: true,
    });
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    expect((await f.store.readTask(f.run.task))!.task.closedAt).toBe(NOW);
  });
  it('a later failed reply still settles after an older completed delivery', async () => {
    const f = await waiting();
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => true,
    );
    await drainOutbox(f.deps);
    vi.mocked(f.fetchImpl).mockClear();
    f.deliver.mockClear();
    const later = await laterPark(f, false);
    await drainOutbox(f.deps);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledOnce();
    expect(f.deliver.mock.calls[0]?.[1]).toMatchObject({
      runId: later.runId,
      ok: false,
    });
    expect(f.deliver.mock.calls[0]?.[1]).not.toHaveProperty('deliveryStage');
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
  });
  it('native item cancellation retires monitoring during an active correction', async () => {
    const f = await waiting();
    const correction = await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'correction', head: HEAD, reason: 'review change' },
      () => true,
    );
    if (isRefusal(correction)) throw Error(correction.reason);
    const active = correction.additionalRuns![0]!;
    const canceled = await f.orchestrator.cancel(
      active.runId,
      'native item canceled',
      { workId: WORK_ID },
    );
    if (isRefusal(canceled)) throw Error(canceled.reason);
    expect(canceled.task.closedAt).toBe(NOW);
    expect(
      (await drainOutbox({ ...f.deps, now: () => '2026-08-29T12:01:00.000Z' }))
        .failed,
    ).toEqual([]);
    expect(
      vi
        .mocked(f.fetchImpl)
        .mock.calls.some(([input]) => String(input).includes('/pulls/')),
    ).toBe(false);
    expect(
      f.deliver.mock.calls
        .map((call) => call[1])
        .filter((payload) => payload.deliveryStage === 'complete'),
    ).toEqual([]);
    expect(f.deliver.mock.calls.at(-1)?.[1]).toMatchObject({
      runId: active.runId,
      state: 'canceled',
    });
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    expect(
      await f.orchestrator.observeDelivery(
        f.run.runId,
        { kind: 'merged', head: HEAD, mergeCommit: MERGE },
        () => true,
      ),
    ).toMatchObject({ refused: true, reason: 'task-closed' });
  });

  it('delayed native final survives a later ready handoff with its immutable identity', async () => {
    const f = await waiting();
    await f.orchestrator.observeDelivery(
      f.run.runId,
      { kind: 'merged', head: HEAD, mergeCommit: MERGE },
      () => true,
    );
    const originalBinding = (await f.store.readRun(f.run.runId))!.delivery;
    f.deliver.mockRejectedValueOnce(Error('temporary lost response'));
    expect((await drainOutbox(f.deps)).failed).toHaveLength(1);
    const request = await f.orchestrator.request({
      taskId: f.run.task,
      requestId: 'later-ready-reply',
      pipeline: 'claude',
      params: { mode: 'reply', replyPrincipal: 'user:operator' },
    });
    if (isRefusal(request)) throw Error(request.reason);
    const later = decidedRun(request);
    await f.orchestrator.confirmDispatch(later.runId);
    const head = 'd'.repeat(40);
    const laterResult = {
      ok: true,
      summary: 'pull-request',
      ref: 'https://github.com/octo/example/pull/13',
      message: 'Later ready PR',
    };
    const report = await f.orchestrator.report(
      later.runId,
      laterResult,
      undefined,
      undefined,
      {
        runId: later.runId,
        repo: 'octo/example',
        number: 13,
        baseRef: 'main',
        head,
        state: 'waiting',
        observedAt: NOW,
      },
    );
    if (isRefusal(report)) throw Error(report.reason);
    await drainOutbox(f.deps);
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/pulls/13'))
          return Response.json({
            number: 13,
            body: `<!-- attempt-claim:g2:${later.runId} -->`,
            state: 'open',
            draft: false,
            head: { sha: head },
            base: { ref: 'main' },
            user: { login: 'author' },
            merged: false,
            merge_commit_sha: null,
            auto_merge: { merge_method: 'squash' },
          });
        if (url.endsWith('/graphql'))
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: head,
                  reviews: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [
                      {
                        state: 'APPROVED',
                        author: { login: 'reviewer' },
                        commit: { oid: head },
                      },
                    ],
                  },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false },
                    nodes: [],
                  },
                },
              },
            },
          });
        if (url.includes('/rules/branches/'))
          return Response.json([
            { type: 'pull_request' },
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: [{ context: 'Verify' }] },
            },
          ]);
        if (url.includes(`/commits/${head}/check-runs`))
          return Response.json({
            total_count: 1,
            check_runs: [
              {
                name: 'Verify',
                head_sha: head,
                status: 'queued',
                conclusion: null,
              },
            ],
          });
        return f.fetchImpl(input, init);
      },
    );
    const retry = await drainOutbox({
      ...f.deps,
      fetchImpl,
      now: () => '2026-08-29T12:02:00.000Z',
    });
    expect(retry.failed).toEqual([]);
    expect(retry.reported).toContain(f.run.runId);
    const originalFinals = f.deliver.mock.calls
      .map((call) => call[1])
      .filter(
        (payload) => payload.eventId === `delivery-outcome/${f.run.runId}`,
      );
    expect(originalFinals).toHaveLength(2);
    expect(originalFinals[1]).toEqual(originalFinals[0]);
    expect(originalFinals[1]).toMatchObject({
      runId: f.run.runId,
      deliveryStage: 'complete',
      ref: f.original.ref,
    });
    expect(
      f.deliver.mock.calls
        .map((call) => call[1])
        .filter(
          (payload) =>
            payload.runId === f.run.runId &&
            payload.deliveryStage === undefined,
        ),
    ).toHaveLength(1);
    expect((await f.store.readTask(f.run.task))!.task.delivery).toMatchObject({
      runId: later.runId,
      head,
      state: 'waiting',
    });
    expect((await f.store.readRun(f.run.runId))!.delivery).toEqual(
      originalBinding,
    );
    expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    expect((await f.store.readRun(later.runId))!.result).toEqual(laterResult);
  });

  it.each(['wrong-run', 'waiting', 'missing-merge'] as const)(
    'suppresses a final event without its own complete immutable %s binding',
    async (cause) => {
      const f = await waiting();
      await f.orchestrator.observeDelivery(
        f.run.runId,
        { kind: 'merged', head: HEAD, mergeCommit: MERGE },
        () => true,
      );
      const task = (await f.store.readTask(f.run.task))!;
      const original = (await f.store.readRun(f.run.runId))!;
      const delivery = { ...original.delivery! };
      if (cause === 'wrong-run') delivery.runId = `${f.run.runId}-wrong`;
      if (cause === 'waiting') delivery.state = 'waiting';
      if (cause === 'missing-merge') delete delivery.mergeCommit;
      await f.store.apply({
        expectedRevision: task.revision,
        decision: {
          task: task.task,
          run: { ...original, delivery },
          outbox: [],
        },
      });
      await drainOutbox(f.deps);
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(f.deliver.mock.calls[0]?.[1]).not.toHaveProperty('deliveryStage');
      expect((await f.store.readRun(f.run.runId))!.result).toEqual(f.original);
    },
  );
});

describe('describeLostOutcome', () => {
  const lostRun = (note?: string) =>
    ({
      runId: 'owner/repo#7/r1',
      events: [
        { at: '2026-11-16T01:18:00.000Z', to: 'pending', by: 'request' },
        {
          at: '2026-11-16T02:19:00.000Z',
          to: 'lost',
          by: 'expiry',
          ...(note === undefined ? {} : { note }),
        },
      ],
    }) as unknown as Parameters<typeof describeLostOutcome>[1];
  const retry = {
    runId: 'owner/repo#7/r2',
    requestSource: 'auto-retry',
    requestId: 'retry:owner/repo#7/r1',
  };
  const store = {
    readRun: async (id: string) => (id === retry.runId ? retry : undefined),
  } as unknown as Parameters<typeof describeLostOutcome>[0];
  const task = {
    activeRunId: retry.runId,
    consecutiveLost: 1,
  } as unknown as Parameters<typeof describeLostOutcome>[2];

  // #3392: a Job no node had room for was reported as a lease expiry.
  it('reports a run that never placed as a capacity wait requeued in place', async () => {
    const { body } = await describeLostOutcome(
      store,
      lostRun('placement observation deadline exceeded'),
      { ...task, consecutiveLost: 0 } as typeof task,
    );
    expect(body).toContain('could not start: no cluster node had room');
    expect(body).toContain(
      'Requeued as run owner/repo#7/r2 at its original place',
    );
    expect(body).not.toContain('lease expired');
    expect(body).not.toMatch(/\(attempt \d/);
  });

  it('posts once per capacity-wait streak', async () => {
    const later = {
      ...lostRun('placement observation deadline exceeded'),
      placementWaits: 2,
    } as Parameters<typeof describeLostOutcome>[1];
    const { body } = await describeLostOutcome(store, later, {
      ...task,
      consecutiveLost: 0,
    } as typeof task);
    expect(body).toBeUndefined();
  });

  it('keeps the lease-expiry wording and attempt count for a worker that was lost', async () => {
    const { body } = await describeLostOutcome(
      store,
      lostRun('first heartbeat deadline exceeded'),
      task,
    );
    expect(body).toContain('was lost (no report before its lease expired)');
    expect(body).toContain(
      'Retrying automatically as run owner/repo#7/r2 (attempt 2 of 3)',
    );
  });
});

describe('waiting for an admitted investigator', () => {
  const workId = '01J5Z3K9QX8F0N2B4V6C8D1E4J';
  const childAnchor = { workId };

  async function waitingFixture() {
    const { store, orchestrator } = fixture();
    const parent = await requested(orchestrator, TASK, {
      mode: 'implement',
      pullRequestWork: 'true',
    });
    const child = decidedRun(
      await orchestrator.request({
        taskId: childAnchor,
        requestId: 'investigation',
        pipeline: 'claw-investigator',
        work: {
          origin: { principal: `run:${parent.runId}`, channel: 'console' },
          spec: {
            title: 'Investigation',
            description: 'Collect host evidence',
            pipeline: 'claw-investigator',
            priority: 'background',
            agent: 'octo/example/investigator',
            sourceKey: 'investigation',
          },
        },
      }),
    );
    const fetchImpl = vi.fn(async () =>
      Response.json({
        state: 'open',
        updated_at: NOW,
        assignees: [{ login: 'agent-lcars-bot' }],
      }),
    );
    const drain = (time = NOW) =>
      drainOutbox({ store, orchestrator, tokens, fetchImpl, now: () => time });
    await drain();
    const yieldParent = () =>
      orchestrator.report(parent.runId, {
        ok: true,
        summary: 'waiting-for-agent',
        dependencyWorkId: workId,
      });
    return {
      store,
      orchestrator,
      parent,
      child,
      drain,
      yieldParent,
      fetchImpl,
    };
  }

  it.each([false, true])(
    'resumes once with real failed evidence (child settled first: %s)',
    async (childFirst) => {
      const f = await waitingFixture();
      const failChild = () =>
        f.orchestrator.report(f.child.runId, {
          ok: false,
          summary: 'agent-failed',
          message: 'Host denied the requested check. Disk evidence is partial.',
        });
      if (childFirst) await failChild();
      await f.yieldParent();
      const whilePending = childFirst
        ? undefined
        : await f.drain().then(async () => ({
            runs: (await f.store.listRuns(TASK)).length,
            githubCalls: f.fetchImpl.mock.calls.length,
          }));
      expect(whilePending).toEqual(
        childFirst ? undefined : { runs: 1, githubCalls: 2 },
      );
      if (!childFirst) await failChild();
      await f.drain();
      await f.drain();
      const runs = await f.store.listRuns(TASK);
      expect(runs).toHaveLength(2);
      expect(runs[1]?.sessionDecision).toEqual({
        scope: 'issue',
        reason: 'telemetry-unavailable',
      });
      expect(runs[1]?.params).toMatchObject({
        dependencyState: 'failed',
        dependencyChildRunId: f.child.runId,
        dependencyParentRunId: f.parent.runId,
        pullRequestWork: 'true',
      });
      expect((await f.store.readRun(f.child.runId))?.result?.message).toContain(
        'Disk evidence is partial.',
      );
      expect(await f.store.listRuns(childAnchor)).toHaveLength(1);
      expect(f.fetchImpl.mock.calls.length).toBe(5);
    },
  );

  it('backs off and retires when the GitHub anchor remains unreadable', async () => {
    const f = await waitingFixture();
    await f.yieldParent();
    await f.orchestrator.report(f.child.runId, { ok: true, summary: 'report' });
    f.fetchImpl.mockImplementation(
      async () => new Response(null, { status: 404 }),
    );

    const at = (offsetMs: number) =>
      new Date(Date.parse(NOW) + offsetMs).toISOString();
    const failed = [
      {
        entryId: `wait-for-agent/${f.parent.runId}`,
        error: 'Could not read GitHub anchor for investigator dependency',
      },
    ];

    f.fetchImpl.mockClear();
    expect((await f.drain()).failed).toEqual(failed);
    expect((await f.drain(at(60_000))).failed).toEqual(failed);
    const callsBeforeBackoff = f.fetchImpl.mock.calls.length;
    expect((await f.drain(at(120_000))).failed).toEqual([]);
    expect(f.fetchImpl).toHaveBeenCalledTimes(callsBeforeBackoff);

    expect((await f.drain(at(72 * 60 * 60_000))).failed).toEqual(failed);
    expect((await f.drain(at(73 * 60 * 60_000))).failed).toEqual([]);
    expect(f.fetchImpl).toHaveBeenCalledTimes(callsBeforeBackoff + 1);
    expect(await f.store.listRuns(TASK)).toHaveLength(1);
  });

  it.each(['canceled', 'superseded'])(
    'drops a %s parent wait',
    async (change) => {
      const f = await waitingFixture();
      await f.yieldParent();
      await f.drain();
      if (change === 'canceled')
        f.fetchImpl.mockResolvedValueOnce(
          Response.json({ state: 'closed', updated_at: NOW }),
        );
      else
        await f.orchestrator.request({
          taskId: TASK,
          requestId: 'replacement',
          pipeline: 'codex',
        });
      await f.orchestrator.report(f.child.runId, {
        ok: true,
        summary: 'report',
      });
      await f.drain();
      expect(await f.store.listRuns(TASK)).toHaveLength(
        change === 'canceled' ? 1 : 2,
      );
      expect(
        (await f.store.listRuns(TASK)).some(
          (run) => run.params?.dependencyChildRunId,
        ),
      ).toBe(false);
    },
  );

  it('retains the wait until an already completed parent physically retires', async () => {
    const f = await waitingFixture();
    const claimant = {
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
    };
    expect(
      (
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: NOW,
          ...claimant,
        })
      )?.runId,
    ).toBe(f.parent.runId);
    await f.yieldParent();
    await f.orchestrator.report(f.child.runId, { ok: true, summary: 'report' });
    await f.drain();
    expect(await f.store.listRuns(TASK)).toHaveLength(1);
    await f.orchestrator.executorExited(f.parent.runId, {
      subject: claimant.claimedBySubject,
      runner: claimant.claimedBy,
      claimFingerprint: claimant.tokenHash,
    });
    const operation = (await f.store.readRun(f.parent.runId))
      ?.credentialOperation;
    expect(operation?.kind).toBe('cleanup');
    await f.orchestrator.finishCredentialOperation({
      runId: f.parent.runId,
      operationId: operation!.id,
      claimFingerprint: claimant.tokenHash,
      leaseRetiredAtSequence: 0,
      now: () => NOW,
    });
    expect((await f.store.readRun(f.parent.runId))?.queue?.state).toBe(
      'retired',
    );
    await f.store.wakeOutbox({
      entryId: `wait-for-agent/${f.parent.runId}`,
      now: NOW,
    });
    await f.drain();
    expect(await f.store.listRuns(TASK)).toHaveLength(2);
  });
});
