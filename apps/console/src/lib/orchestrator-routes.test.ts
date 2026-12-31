import {
  AGENT_LABELS,
  formatQuickTaskMarker,
} from '@agent-lcars/dispatch-contracts';
import {
  decidedRun,
  isRefusal,
  MemoryStore,
  Orchestrator,
  type TaskId,
} from '@agent-lcars/orchestrator';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  proposalDirectory,
  reviewProposal,
} from '../app/work/workflows/proposal-service';
import type { DispatchTokenProvider } from './github-app-tokens';
import { admitGithubWork } from './github-work-admission';
import { drainOutbox } from './orchestrator-dispatch';
import {
  GITHUB_COMMENT_WINDOW_CONTEXT_PREFIX,
  handleReconcile,
  handleWebhookDelivery,
  type OrchestratorRouteDeps,
  ProjectionRefreshError,
} from './orchestrator-routes';
import { type AgentDefinition, agentKey } from './repository-agent-definition';
import { workPayloadFromGithub } from './work-from-github';
import { workGrants } from './work-grants';
import { providerFallbackAuthority } from './work-provider-fallback';
import { plannerMessage } from './workflow-directory';
import { runWorkflow } from './workflow-engine';

// No env vars are set in this test environment, so `controlPlaneRepository()`
// falls back to this deployment's default -- see deployment.ts/.test.ts.
const REPO = 'jlapenna/agent-lcars';
const ISSUE: TaskId = { repo: REPO, issue: 42 };
const T0 = '2026-08-15T12:00:00.000Z';
const TOKEN = 'gh-test-token-0123456789';
// Trivial fixed-token stub (`AmbientTokenProvider` itself was retired in
// #1284 - see github-app-tokens.ts).
const tokens: DispatchTokenProvider = { tokenFor: async () => TOKEN };
class Clock {
  constructor(private value: string) {}
  now(): string {
    return this.value;
  }
  advanceMinutes(minutes: number): void {
    this.value = new Date(
      Date.parse(this.value) + minutes * 60_000,
    ).toISOString();
  }
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/** Outcome comments and issue projections each succeed with 201. */
function fakeFetch(): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function fixture(
  makeOrchestrator: (store: MemoryStore, clock: Clock) => Orchestrator = (
    store,
    clock,
  ) => new Orchestrator(store, clock),
) {
  const clock = new Clock(T0);
  const store = new MemoryStore();
  const orchestrator = makeOrchestrator(store, clock);
  const { fetchImpl, calls } = fakeFetch();
  const deps: OrchestratorRouteDeps = {
    store,
    orchestrator,
    now: () => clock.now(),
    tokens,
    fetchImpl,
    // `now` pins `drainOutbox`'s own clock to `clock` -- the same one
    // stamping entry `createdAt` -- so a fixture built on `T0` never looks
    // stale against the default (real wall-clock) `now` and spuriously
    // trips the anchor-closed check (`isStaleReport` in
    // orchestrator-dispatch.ts).
    drain: () =>
      drainOutbox({
        store,
        orchestrator,
        tokens,
        fetchImpl,
        routeAgentEvent: async () => undefined,
        now: () => clock.now(),
      }),
    refreshGithubAnchorProjection: vi.fn().mockResolvedValue(undefined),
  };
  return { clock, store, orchestrator, deps, calls };
}

function labeledIssuePayload(overrides: Record<string, unknown> = {}) {
  const label = (overrides['label'] ?? { name: 'agent:claude' }) as {
    name: string;
  };
  const issue = overrides['issue'] as Record<string, unknown> | undefined;
  return {
    action: 'labeled',
    repository: { full_name: REPO },
    issue: {
      state: 'open',
      number: ISSUE.issue,
      title: 'Issue title',
      body: 'Issue body',
      labels: [label],
    },
    label: { name: 'agent:claude' },
    sender: { login: 'jlapenna' },
    ...overrides,
    ...(issue === undefined ? {} : { issue: { labels: [label], ...issue } }),
  };
}

function completeIssuePayload(overrides: Record<string, unknown> = {}) {
  return labeledIssuePayload({
    issue: {
      number: ISSUE.issue,
      title: 'Persist this webhook anchor',
      body: 'Queue rendering must read the control-plane projection.',
      html_url: `https://github.com/${REPO}/issues/${ISSUE.issue}`,
      state: 'open',
      updated_at: T0,
      user: { login: 'jlapenna' },
      labels: [{ name: 'bug' }],
      assignees: [],
    },
    label: { name: 'bug' },
    ...overrides,
  });
}

function closedIssuePayload(
  number = ISSUE.issue,
  closedAt = T0,
  overrides: Record<string, unknown> = {},
) {
  return completeIssuePayload({
    action: 'closed',
    issue: {
      ...completeIssuePayload().issue,
      number,
      state: 'closed',
      closed_at: closedAt,
      updated_at: closedAt,
    },
    ...overrides,
  });
}

/** Drives a full label-delivery -> request -> dispatch cycle and returns the
 *  resulting runId, for tests that need an already-running run to build on. */
async function dispatchedRun(
  deps: OrchestratorRouteDeps,
  deliveryId = 'delivery-1',
): Promise<string> {
  const result = await handleWebhookDelivery(deps, {
    event: 'issues',
    deliveryId,
    payload: labeledIssuePayload(),
  });
  return result.body['runId'] as string;
}

/** Claims an already-dispatched QueueExecutor run so lease expiry models a
 * silent worker rather than capacity-bound work that is still waiting. */
async function claimDispatchedRun(
  deps: OrchestratorRouteDeps,
  store: MemoryStore,
): Promise<string> {
  const runId = await dispatchedRun(deps);
  const claimed = await store.claimQueuedRun({
    pipelines: ['claude'],
    now: T0,
    claimedBy: 'test-executor',
    claimedBySubject: 'executor@example.com',
    tokenHash: 'test-token-hash',
  });
  expect(claimed?.runId).toBe(runId);
  return runId;
}

describe('GitHub issue agent profiles', () => {
  const label = { name: 'agent:planner' };
  const grant = {
    principal: 'user:admin',
    scopes: ['work.claw.admit'],
    subjects: ['github:jlapenna'],
    pipelines: ['claw-default'],
  };
  const definition: AgentDefinition = {
    name: 'planner',
    repository: REPO,
    manifest: { description: 'Plan' },
    revision: 'e'.repeat(40),
    digest: 'd'.repeat(64),
    fileCount: 4,
  };
  const delivery = (overrides: Record<string, unknown> = {}) => ({
    event: 'issues',
    deliveryId: 'delivery-1',
    payload: {
      ...completeIssuePayload(),
      label,
      sender: { login: 'jlapenna', type: 'User' },
      issue: {
        ...completeIssuePayload().issue,
        user: { login: 'outside' },
        labels: [label],
        body: '/codex do this now',
      },
      ...overrides,
    },
  });
  function setup() {
    vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', REPO);
    vi.stubEnv(
      'AGENT_LCARS_WATCHED_REPOS',
      JSON.stringify([
        {
          owner: 'jlapenna',
          name: 'agent-lcars',
          issueProfiles: {
            [label.name]: 'planner',
            'agent:breakdown': 'planner',
          },
        },
      ]),
    );
    vi.stubEnv('AGENT_LCARS_WORK_GRANTS', JSON.stringify([grant]));
    const catalog = {
      id: agentKey(REPO, 'planner'),
      repository: REPO,
      name: 'planner',
      enabled: true,
      definition,
      refreshedAt: T0,
    };
    const read = async (id: string) =>
      id === catalog.id ? catalog : undefined;
    const context = fixture();
    context.deps.issueAgents = { read };
    return { ...context, catalog };
  }
  afterEach(() => vi.unstubAllEnvs());

  it.each([...AGENT_LABELS])(
    'keeps %s on the %s coding pipeline alongside custom agents',
    async (name, pipeline) => {
      const { deps, store } = setup();
      vi.stubEnv('AGENT_LCARS_WORK_GRANTS', '[]');
      const trigger = { name };
      const input = delivery({
        label: trigger,
        issue: { ...completeIssuePayload().issue, labels: [trigger] },
      });
      const result = await handleWebhookDelivery(deps, input);
      expect(result.body).toMatchObject({
        dispatched: true,
        runId: `${REPO}#42/r1`,
      });
      expect((await store.readTask(ISSUE))?.task.work.spec).toMatchObject({
        pipeline,
      });
    },
  );

  it('turns a labeled issue into a reviewed workflow and releases only satisfied dependencies', async () => {
    const { deps, store, orchestrator, catalog, calls } = setup();
    const permissions = {
      ...grant,
      pipelines: ['claw-default', 'codex'],
      scopes: ['work.operator', 'work.claw.admit'],
    };
    vi.stubEnv('AGENT_LCARS_WORK_GRANTS', JSON.stringify([permissions]));
    const ctx: Parameters<typeof reviewProposal>[0] = {
      runtime: deps,
      now: () => new Date(T0),
      grants: workGrants,
      principal: {
        principal: grant.principal,
        subject: 'github:jlapenna',
        via: 'session',
        scopes: new Set(['work.operator', 'work.claw.admit']),
        pipelines: permissions.pipelines,
      },
      agents: { list: async () => [catalog], read: deps.issueAgents!.read },
    };
    const issue = await handleWebhookDelivery(deps, delivery());
    const workId = String(issue.body['workId']);
    const claim = (pipeline: string) =>
      store.claimQueuedRun({
        pipelines: [pipeline],
        now: T0,
        claimedBy: 'fixture',
        claimedBySubject: 'test@example.com',
        tokenHash: 'hash',
      });
    const run = await claim('claw-default');
    const source = { workId, runId: run!.runId };
    expect(source.runId).toBe('work:' + workId + '/r1');
    const message = String(run?.sourceRevision?.input['message']);
    const brief = JSON.parse(
      await plannerMessage(
        REPO + '/planner',
        grant.principal,
        message,
        ctx.agents,
      ),
    );
    expect(brief).toEqual({
      request: expect.stringContaining(REPO + '#42'),
      availableAgents: [
        { name: 'codex', coding: true, description: expect.any(String) },
      ],
    });
    const task = {
      key: 'inventory',
      title: 'Inventory',
      description: 'Check files',
      needs: [],
      acceptance: ['List files'],
      agent: 'codex',
    };
    const proposal = {
      version: 1,
      title: 'Release',
      assumptions: [],
      questions: [],
      tasks: [task, { ...task, key: 'review', needs: ['inventory'] }],
    };
    const report = JSON.stringify(proposal);
    const complete = async (runId: string, message: string) => {
      const result = await orchestrator.report(
        runId,
        { ok: true, summary: 'report', message },
        'hash',
      );
      expect(isRefusal(result)).toBe(false);
    };
    await complete(source.runId, report);
    expect(await reviewProposal(ctx, { source })).toEqual({});
    const edit = { action: 'save' as const, version: 0, repo: REPO, report };
    const saved = await reviewProposal(ctx, { source, change: edit });
    expect(saved.draft?.source).toEqual({ ...source, repo: REPO, issue: 42 });
    expect(await store.listLiveRuns()).toHaveLength(0);
    const updated = {
      ...edit,
      version: 1,
      report: report.replace('Check files', 'Check reviewed inventory'),
    };
    const resumed = { id: saved.draft!.id };
    const revised = await reviewProposal(ctx, {
      source: resumed,
      change: updated,
    });
    expect(revised.draft?.version).toBe(2);
    expect(await reviewProposal(ctx, { source })).toEqual(revised);
    expect((await proposalDirectory(ctx)).drafts).toMatchObject([resumed]);
    expect(
      (
        await reviewProposal(
          { ...ctx, principal: { ...ctx.principal!, principal: 'other' } },
          { source: resumed },
        )
      ).error,
    ).toBeTruthy();
    expect(
      (await reviewProposal(ctx, { source, change: { ...edit, version: 1 } }))
        .error,
    ).toMatch(/changed/);
    expect(
      (
        await reviewProposal(
          { ...ctx, grants: () => [] },
          {
            source,
            change: {
              ...updated,
              version: 2,
              action: 'approve',
              implement: [],
            },
          },
        )
      ).error,
    ).toBeTruthy();
    expect(await store.listLiveRuns()).toHaveLength(0);
    const approve = () =>
      reviewProposal(ctx, {
        source: resumed,
        change: { ...updated, version: 2, action: 'approve', implement: [] },
      });
    const [first, retry] = await Promise.all([approve(), approve()]);
    expect(first.workflowId).toBeTruthy();
    expect(retry).toEqual(first);
    expect(await reviewProposal(ctx, { source })).toEqual(first);
    expect((await proposalDirectory(ctx)).drafts).toEqual([]);
    const id = first.workflowId!;
    expect(await store.readWorkflow(id)).toMatchObject({
      proposalId: resumed.id,
      view: { steps: [{ state: 'running' }, { state: 'waiting' }] },
    });
    expect(await store.listLiveRuns()).toHaveLength(1);
    const child = await claim('codex');
    expect(child).toBeDefined();
    expect((await store.readTask(child!.task))?.task.work.spec).toMatchObject({
      deliverable: 'report',
      description: expect.stringContaining('Check reviewed inventory'),
    });
    await complete(child!.runId, 'Inventory done');
    const view = await runWorkflow(store, {
      id,
      grants: workGrants(),
      now: new Date(T0),
    });
    expect(view.steps[1]?.state).toBe('running');
    await deps.drain();
    const last = await claim('codex');
    expect(last?.runId).toBe(view.steps[1]?.runId);
    await complete(last!.runId, 'Reviewed');
    expect(
      (
        await runWorkflow(store, {
          id,
          grants: workGrants(),
          now: new Date(T0),
        })
      ).state,
    ).toBe('done');
    expect((await store.readWorkflow(id))?.proposalId).toBe(resumed.id);
    expect(await approve()).toEqual(first);
    expect(await store.listLiveRuns()).toHaveLength(0);
    expect(calls).toEqual([]);
  });
  it('queues one pinned report, isolates issue text and coalesces only newer requests', async () => {
    const { deps, store, calls } = setup();
    const input = delivery();
    const first = await handleWebhookDelivery(deps, input);
    expect(first).toMatchObject({
      status: 200,
      body: { workId: expect.any(String), duplicate: false },
    });
    const workId = String(first.body['workId']);
    expect(await handleWebhookDelivery(deps, input)).toMatchObject({
      body: { workId, duplicate: true },
    });
    const task = async () => (await store.readTask({ workId }))!.task;
    expect(await task()).toMatchObject({
      runCount: 1,
      work: {
        origin: { channel: 'github', principal: grant.principal },
        spec: {
          agent: REPO + '/planner',
          pipeline: 'claw-default',
          title: expect.stringContaining(REPO + '#42'),
        },
      },
    });
    const firstRun = await store.readRun('work:' + workId + '/r1');
    expect(firstRun).toMatchObject({
      params: { mode: 'claw' },
      sourceRevision: {
        input: {
          digest: definition.digest,
          revision: definition.revision,
          message: expect.stringContaining('/codex do this now'),
        },
      },
    });
    const revise = (updated_at: string, body: string) =>
      handleWebhookDelivery(deps, {
        ...delivery({ issue: { ...input.payload.issue, updated_at, body } }),
        deliveryId: body,
      });
    await revise('2026-08-15T12:01:00Z', 'newer');
    await revise('2026-08-15T12:00:01Z', 'late');
    await revise('2026-08-15T12:01:00Z', 'equal');
    expect(await task()).toMatchObject({
      runCount: 2,
      desiredRevision: { input: { message: expect.stringContaining('newer') } },
    });
    const claimed = await store.claimQueuedRun({
      pipelines: ['claw-default'],
      now: T0,
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'hash',
    });
    expect(claimed?.runId).toBe('work:' + workId + '/r2');
    expect(await store.readTask(ISSUE)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('binds by configured label and repository, independent of the agent name', async () => {
    const { deps, store } = setup();
    const alias = { name: 'agent:breakdown' };
    const input = delivery({
      label: alias,
      issue: { ...delivery().payload.issue, labels: [alias] },
    });
    vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', REPO + ',other/repo');
    vi.stubEnv(
      'AGENT_LCARS_WATCHED_REPOS',
      JSON.stringify([
        {
          owner: 'jlapenna',
          name: 'agent-lcars',
          issueProfiles: { [alias.name]: 'planner' },
        },
        { owner: 'other', name: 'repo' },
      ]),
    );
    expect(
      await handleWebhookDelivery(deps, {
        ...input,
        payload: { ...input.payload, repository: { full_name: 'other/repo' } },
      }),
    ).toMatchObject({ body: { refused: 'issue-profile-unbound' } });
    expect(await handleWebhookDelivery(deps, input)).toMatchObject({
      body: { workId: expect.any(String) },
    });
    expect(await store.listNativeTasks()).toMatchObject([
      { task: { work: { spec: { agent: REPO + '/planner' } } } },
    ]);
  });

  it('never replays a signed label event against a replacement agent', async () => {
    const { deps, store, catalog } = setup();
    const original = await handleWebhookDelivery(deps, delivery());
    const replay = { ...delivery(), deliveryId: 'changed-header' };
    expect(await handleWebhookDelivery(deps, replay)).toMatchObject({
      body: { workId: original.body['workId'], duplicate: true },
    });
    vi.stubEnv(
      'AGENT_LCARS_WATCHED_REPOS',
      JSON.stringify([
        {
          owner: 'jlapenna',
          name: 'agent-lcars',
          issueProfiles: { [label.name]: 'replacement' },
        },
      ]),
    );
    catalog.name = 'replacement';
    catalog.id = agentKey(REPO, catalog.name);
    catalog.definition = { ...definition, name: catalog.name };
    expect(await handleWebhookDelivery(deps, replay)).toMatchObject({
      status: 200,
      body: { refused: 'issue-profile-admission', code: 'CONFLICT' },
    });
    expect(await store.listNativeTasks()).toHaveLength(1);
  });

  it('requires a human administrator with both the claw scope and runtime', async () => {
    const { deps, store } = setup();
    for (const [login, type, grants] of [
      ['outside', 'User', [{ ...grant, subjects: ['github:outside'] }]],
      ['jlapenna', 'Bot', [grant]],
      ['jlapenna', undefined, [grant]],
      ['jlapenna', 'User', []],
      ['jlapenna', 'User', [{ ...grant, scopes: ['work.operator'] }]],
      ['jlapenna', 'User', [{ ...grant, pipelines: ['claw-other'] }]],
    ] as const) {
      vi.stubEnv('AGENT_LCARS_WORK_GRANTS', JSON.stringify(grants));
      expect(
        await handleWebhookDelivery(
          deps,
          delivery({ sender: { login, type } }),
        ),
      ).toMatchObject({ status: 200, body: { refused: expect.any(String) } });
    }
    expect(await store.listNativeTasks()).toEqual([]);
  });

  it('refuses disabled agents and named profiles even when they point to the default runtime', async () => {
    const { deps, catalog, store } = setup();
    catalog.enabled = false;
    expect((await handleWebhookDelivery(deps, delivery())).body).toHaveProperty(
      'refused',
    );
    catalog.enabled = true;
    vi.stubEnv(
      'AGENT_LCARS_AGENT_PROFILES',
      JSON.stringify([
        { name: 'ops', runtime: 'claw-default', repositories: [REPO] },
      ]),
    );
    catalog.definition = {
      ...definition,
      manifest: { ...definition.manifest, profile: 'ops' },
    };
    expect((await handleWebhookDelivery(deps, delivery())).body).toHaveProperty(
      'refused',
    );
    expect(await store.listNativeTasks()).toEqual([]);
  });

  it('requires the exact binding, open issue, complete snapshot and bounded input', async () => {
    const { deps, store, calls } = setup();
    const { issue } = delivery().payload;
    const smoke = { name: 'agent:smoke' };
    for (const override of [
      { label: smoke, issue: { ...issue, labels: [smoke] } },
      { action: 'opened' },
      { action: 'unlabeled' },
      { issue: { ...issue, labels: undefined } },
      { issue: { ...issue, labels: [smoke] } },
      {
        issue: {
          ...issue,
          labels: [label, { name: 'agent-option:cross-repo' }],
        },
      },
      { issue: { ...issue, updated_at: undefined } },
      { issue: { ...issue, state: 'closed' } },
      { issue: { ...issue, pull_request: {} } },
      { issue: { ...issue, body: '😀'.repeat(65536) } },
    ]) {
      const result = await handleWebhookDelivery(deps, delivery(override));
      expect(result.status).toBe(200);
      expect(result.body['refused'] ?? result.body['ignored']).toBeTruthy();
    }
    expect(await store.listNativeTasks()).toEqual([]);
    expect(await store.readTask(ISSUE)).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe('handleWebhookDelivery', () => {
  it.each(['issues', 'pull_request'])(
    'acknowledges concurrent conflicting %s deliveries and replay without work or GitHub mutations',
    async (event) => {
      const { deps, store, calls } = fixture();
      const request = vi.spyOn(deps.orchestrator, 'request');
      const labels = [
        { name: 'agent:codex' },
        { name: 'agent:claude' },
        { name: 'review:opencode' },
      ];
      const key = event === 'issues' ? 'issue' : 'pull_request';
      const payload = (trigger: string, reverse = false) => ({
        action: 'labeled',
        repository: { full_name: REPO },
        [key]: {
          ...completeIssuePayload().issue,
          labels: reverse ? [...labels].reverse() : labels,
          assignees: [{ login: 'agent-lcars-bot' }, { login: 'jlapenna' }],
        },
        label: { name: trigger },
        sender: { login: 'jlapenna' },
      });
      const first = payload('agent:claude');
      const original = structuredClone(first);
      const [left, right] = await Promise.all([
        handleWebhookDelivery(deps, {
          event,
          deliveryId: 'conflict-claude',
          payload: first,
        }),
        handleWebhookDelivery(deps, {
          event,
          deliveryId: 'conflict-codex',
          payload: payload('agent:codex', true),
        }),
      ]);
      expect(left).toEqual(right);
      expect(left).toMatchObject({
        status: 200,
        body: {
          refused: 'routing-label-conflict',
          namespace: 'agent',
          labels: ['agent:claude', 'agent:codex'],
          message: expect.stringContaining('A maintainer must explicitly'),
        },
      });
      expect(
        await handleWebhookDelivery(deps, {
          event,
          deliveryId: 'conflict-claude',
          payload: first,
        }),
      ).toEqual(left);
      expect(first).toEqual(original);
      expect(request).not.toHaveBeenCalled();
      expect(await store.readTask(ISSUE)).toBeUndefined();
      expect(await store.listRuns(ISSUE)).toEqual([]);
      expect(calls).toEqual([]);
      expect(deps.refreshGithubAnchorProjection).toHaveBeenCalledWith(ISSUE);
    },
  );

  it('retains previously admitted Work, run, labels, and ownership when a conflict arrives', async () => {
    const { deps, store, calls } = fixture();
    await dispatchedRun(deps);
    const task = await store.readTask(ISSUE);
    const runs = await store.listRuns(ISSUE);
    calls.length = 0;
    const payload = labeledIssuePayload({
      issue: {
        ...completeIssuePayload().issue,
        labels: [{ name: 'agent:claude' }, { name: 'agent:codex' }],
        assignees: [{ login: 'agent-lcars-bot' }],
      },
      label: { name: 'agent:codex' },
    });
    const original = structuredClone(payload);
    expect(
      await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'later-conflict',
        payload,
      }),
    ).toMatchObject({ body: { refused: 'routing-label-conflict' } });
    expect(await store.readTask(ISSUE)).toEqual(task);
    expect(await store.listRuns(ISSUE)).toEqual(runs);
    expect(payload).toEqual(original);
    expect(calls).toEqual([]);
  });

  it('keeps a refused delivery retryable if refreshing its projection fails', async () => {
    const { deps, store } = fixture();
    deps.refreshGithubAnchorProjection = vi
      .fn()
      .mockRejectedValue(new Error('projection unavailable'));
    await expect(
      handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'conflict-refresh',
        payload: labeledIssuePayload({
          issue: {
            ...completeIssuePayload().issue,
            labels: [{ name: 'agent:claude' }, { name: 'agent:codex' }],
          },
        }),
      }),
    ).rejects.toBeInstanceOf(ProjectionRefreshError);
    expect(await store.listRuns(ISSUE)).toEqual([]);
  });
  it('cancels a queued implementation run when its GitHub anchor closes', async () => {
    const { deps, store } = fixture();
    deps.loadIssueLifecycle = vi.fn().mockResolvedValue({
      state: 'closed',
      sourceUpdatedAt: T0,
    });
    const runId = await dispatchedRun(deps);
    expect(await store.readRun(runId)).toMatchObject({
      state: 'running',
      queue: { state: 'queued' },
      params: { mode: 'implement' },
    });

    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'issue-closed',
      payload: closedIssuePayload(),
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'unhandled-action', canceledRunId: runId },
    });
    expect(await store.readRun(runId)).toMatchObject({
      state: 'canceled',
      queue: { state: 'retired' },
      events: expect.arrayContaining([
        expect.objectContaining({
          to: 'canceled',
          note: `GitHub anchor confirmed closed at ${T0}`,
        }),
      ]),
    });
    expect((await store.readTask(ISSUE))?.task.activeRunId).toBeUndefined();
  });

  it.each([
    { params: { mode: 'review', reviewHead: 'a'.repeat(40) }, canceled: true },
    { params: { mode: 'review' }, canceled: false },
  ])(
    'cancels a queued review of a recorded head when its pull request closes ($params)',
    async ({ params, canceled }) => {
      const { deps, store, orchestrator } = fixture();
      deps.loadIssueLifecycle = vi.fn().mockResolvedValue({
        state: 'closed',
        sourceUpdatedAt: T0,
      });
      const admitted = await orchestrator.request({
        taskId: ISSUE,
        requestId: 'queued-review',
        pipeline: 'claude',
        params,
        work: { spec: { title: 'review' } },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const runId = decidedRun(admitted).runId;
      await store.enqueueRun({ runId, now: T0 });

      const result = await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'review-anchor-closed',
        payload: closedIssuePayload(),
      });

      expect(result.body['canceledRunId']).toBe(canceled ? runId : undefined);
      expect(await store.readRun(runId)).toMatchObject(
        canceled
          ? { state: 'canceled', queue: { state: 'retired' } }
          : { queue: { state: 'queued' } },
      );
    },
  );

  it('wakes a waiting delivery monitor when its pull request changes, then drains', async () => {
    const { deps, store, orchestrator, clock } = fixture();
    const admitted = await orchestrator.request({
      taskId: ISSUE,
      requestId: 'monitored',
      pipeline: 'claude',
      work: { spec: { title: 'deliver' } },
    });
    if (isRefusal(admitted)) throw new Error(admitted.reason);
    const run = decidedRun(admitted);
    const versioned = (await store.readTask(ISSUE))!;
    const later = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
    await store.apply({
      decision: {
        task: {
          ...versioned.task,
          delivery: {
            runId: run.runId,
            repo: REPO,
            number: 99,
            baseRef: 'main',
            head: 'a'.repeat(40),
            state: 'waiting',
            observedAt: T0,
          },
        },
        outbox: [
          {
            entryId: `delivery/${run.runId}`,
            kind: 'monitor-delivery',
            task: ISSUE,
            runId: run.runId,
            state: 'pending',
            attempts: 0,
            nextAttemptAt: later,
            createdAt: T0,
            updatedAt: T0,
          },
        ],
      },
      expectedRevision: versioned.revision,
    });
    const drain = vi
      .fn()
      .mockResolvedValue({ dispatched: [], reported: [], failed: [] });
    deps.drain = drain;
    const claimable = () =>
      store.claimPendingOutbox({
        now: clock.now(),
        leaseExpiresAt: later,
        limit: 10,
        excludeEntryIds: new Set(),
      });

    // Another PR's event wakes nothing.
    await handleWebhookDelivery(deps, {
      event: 'check_run',
      deliveryId: 'other-pr',
      payload: {
        action: 'completed',
        repository: { full_name: REPO },
        check_run: { pull_requests: [{ number: 98 }] },
      },
    });
    expect(drain).not.toHaveBeenCalled();

    await handleWebhookDelivery(deps, {
      event: 'check_run',
      deliveryId: 'bound-pr',
      payload: {
        action: 'completed',
        repository: { full_name: REPO },
        check_run: { pull_requests: [{ number: 99 }] },
      },
    });
    expect(drain).toHaveBeenCalledWith(10);
    const woken = (await claimable()).filter(
      (entry) => entry.kind === 'monitor-delivery',
    );
    expect(woken.map((entry) => entry.entryId)).toEqual([
      `delivery/${run.runId}`,
    ]);

    // Leased now: a review event is a no-op and never reaches the drain again.
    await handleWebhookDelivery(deps, {
      event: 'pull_request_review',
      deliveryId: 'review',
      payload: {
        action: 'submitted',
        repository: { full_name: REPO },
        pull_request: { number: 99 },
        review: { state: 'approved' },
        sender: { login: 'jlapenna' },
      },
    });
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('cancels queued implementation work when its pull request merges', async () => {
    const { deps, store } = fixture();
    deps.loadIssueLifecycle = vi.fn().mockResolvedValue({
      state: 'closed',
      sourceUpdatedAt: T0,
    });
    const admitted = await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'pr-implementation',
      payload: {
        action: 'labeled',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          number: ISSUE.issue,
          title: 'Implement on this pull request',
          body: 'Queued implementation work.',
          labels: [{ name: 'agent:claude' }],
        },
        label: { name: 'agent:claude' },
        sender: { login: 'jlapenna' },
      },
    });
    const runId = admitted.body['runId'] as string;

    const result = await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'pr-merged',
      payload: {
        action: 'closed',
        repository: { full_name: REPO },
        pull_request: {
          ...completeIssuePayload().issue,
          state: 'closed',
          closed_at: T0,
          merged: true,
          merged_at: T0,
        },
        sender: { login: 'jlapenna' },
      },
    });
    expect(result.body).toEqual({
      ignored: 'unhandled-action',
      canceledRunId: runId,
    });
    expect(await store.readRun(runId)).toMatchObject({
      state: 'canceled',
      queue: { state: 'retired' },
    });
  });

  it('makes duplicate and stale close deliveries harmless to a reopened generation', async () => {
    const { clock, deps, store } = fixture();
    deps.loadIssueLifecycle = vi
      .fn()
      .mockResolvedValueOnce({ state: 'closed', sourceUpdatedAt: T0 })
      .mockResolvedValueOnce({ state: 'closed', sourceUpdatedAt: T0 })
      .mockResolvedValue({ state: 'open', sourceUpdatedAt: clock.now() });
    const firstRunId = await dispatchedRun(deps);
    const closure = {
      event: 'issues',
      deliveryId: 'old-close',
      payload: closedIssuePayload(),
    };
    await handleWebhookDelivery(deps, closure);
    await expect(handleWebhookDelivery(deps, closure)).resolves.toEqual({
      status: 200,
      body: { ignored: 'unhandled-action' },
    });

    clock.advanceMinutes(1);
    const reopened = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'reopened-generation',
      payload: labeledIssuePayload(),
    });
    const secondRunId = reopened.body['runId'] as string;
    expect(secondRunId).not.toBe(firstRunId);

    await expect(
      handleWebhookDelivery(deps, {
        ...closure,
        deliveryId: 'old-close-redelivery',
      }),
    ).resolves.toEqual({
      status: 200,
      body: { ignored: 'unhandled-action' },
    });
    expect(await store.readRun(secondRunId)).toMatchObject({
      state: 'running',
      queue: { state: 'queued' },
    });
    expect((await store.readTask(ISSUE))?.task.activeRunId).toBe(secondRunId);
  });

  it('preserves the same queued generation when a delayed close arrives after reopen', async () => {
    const { deps, store } = fixture();
    const runId = await dispatchedRun(deps, 'same-generation-reopened');
    deps.loadIssueLifecycle = vi.fn().mockResolvedValue({
      state: 'open',
      sourceUpdatedAt: '2026-08-15T12:01:00.000Z',
    });

    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delayed-close-after-reopen',
      payload: closedIssuePayload(),
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'unhandled-action' },
    });
    expect(await store.readRun(runId)).toMatchObject({
      state: 'running',
      queue: { state: 'queued' },
    });
  });

  it.each(['review', 'reply'] as const)(
    'preserves queued %s work when the GitHub anchor closes',
    async (mode) => {
      const { deps, store, orchestrator } = fixture();
      const requested = await orchestrator.request({
        taskId: ISSUE,
        requestId: `${mode}-request`,
        pipeline: 'claude',
        params: { mode },
        work: workPayloadFromGithub({
          title: 'Explicit closed-anchor work',
          body: 'Keep supported modes usable.',
          pipeline: 'claude',
          repo: REPO,
          actor: 'jlapenna',
        }),
      });
      if ('refused' in requested || requested.run === undefined) {
        throw new Error('expected run');
      }
      await deps.drain();

      await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: `closed-during-${mode}`,
        payload: closedIssuePayload(),
      });
      expect(await store.readRun(requested.run.runId)).toMatchObject({
        state: 'running',
        queue: { state: 'queued' },
        params: { mode },
      });
    },
  );

  it('does not cancel implementation work already claimed by an executor', async () => {
    const { deps, store } = fixture();
    const runId = await claimDispatchedRun(deps, store);

    await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'closed-after-claim',
      payload: closedIssuePayload(),
    });
    expect(await store.readRun(runId)).toMatchObject({
      state: 'running',
      queue: { state: 'claimed' },
    });
    expect((await store.readTask(ISSUE))?.task.activeRunId).toBe(runId);
  });

  it.each(['issues', 'pull_request'])(
    'refreshes closed %s without admitting or dispatching work',
    async (event) => {
      const { deps, store, calls } = fixture();
      const key = event === 'issues' ? 'issue' : 'pull_request';
      const payload = {
        action: 'labeled',
        repository: { full_name: REPO },
        [key]: {
          ...completeIssuePayload().issue,
          state: 'closed',
          merged: true,
          merged_at: T0,
        },
        label: { name: 'agent:codex' },
        sender: { login: 'jlapenna' },
      };
      const result = await handleWebhookDelivery(deps, {
        event,
        deliveryId: 'closed-label',
        payload,
      });
      expect(result).toEqual({
        status: 200,
        body: { ignored: 'anchor-closed' },
      });
      expect(await store.readTask(ISSUE)).toBeUndefined();
      expect(await store.listRuns(ISSUE)).toEqual([]);
      expect(calls).toEqual([]);
      expect(deps.refreshGithubAnchorProjection).toHaveBeenCalledWith(ISSUE);
    },
  );

  it('uses a complete unassigned delivery as an exact projection refresh signal', async () => {
    const { deps } = fixture();
    const refresh = vi.fn().mockResolvedValue(undefined);
    deps.refreshGithubAnchorProjection = refresh;

    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'anchor-only-delivery',
      payload: completeIssuePayload(),
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'no-trigger-label' },
    });
    expect(refresh).toHaveBeenCalledWith(ISSUE);
  });

  it('refreshes the affected PR after a submitted or dismissed review', async () => {
    const { deps } = fixture();
    const refresh = vi.fn().mockResolvedValue(undefined);
    deps.refreshGithubAnchorProjection = refresh;

    const result = await handleWebhookDelivery(deps, {
      event: 'pull_request_review',
      deliveryId: 'review-state-delivery',
      payload: {
        action: 'dismissed',
        repository: { full_name: REPO },
        pull_request: { state: 'open', number: ISSUE.issue },
        review: { id: 1234 },
      },
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'unhandled-event' },
    });
    expect(refresh).toHaveBeenCalledWith(ISSUE);
  });

  it('routes only a same-head dismissal of the dedicated LCARS reviewer to base recovery', async () => {
    const { deps } = fixture();
    const recover = vi.fn(async () => undefined);
    deps.recoverStaleLcarsApproval = recover;
    const head = 'a'.repeat(40);
    const payload = {
      action: 'dismissed',
      repository: { full_name: REPO },
      review: {
        id: 123,
        commit_id: head,
        user: { login: 'agent-lcars-reviewer[bot]' },
      },
      pull_request: {
        state: 'open',
        number: 99,
        draft: false,
        head: { sha: head, repo: { full_name: REPO } },
        base: { ref: 'main' },
      },
    };
    await handleWebhookDelivery(deps, {
      event: 'pull_request_review',
      deliveryId: 'eligible-dismissal',
      payload,
    });
    await handleWebhookDelivery(deps, {
      event: 'pull_request_review',
      deliveryId: 'old-head-dismissal',
      payload: {
        ...payload,
        review: { ...payload.review, commit_id: 'b'.repeat(40) },
      },
    });
    expect(recover.mock.calls).toEqual([
      [{ repo: REPO, number: 99, reviewId: 123, head, base: 'main' }],
    ]);
  });

  describe('fleet approval withdrawal', () => {
    const review = (reviewer: { login: string; association: string }) => ({
      action: 'submitted',
      repository: { full_name: REPO, default_branch: 'main' },
      review: {
        id: 7,
        state: 'approved',
        author_association: reviewer.association,
        user: { login: reviewer.login },
      },
      pull_request: {
        state: 'open',
        number: 3800,
        draft: false,
        head: { repo: { full_name: REPO } },
      },
    });

    it.each([
      ['the fleet App', 'agent-lcars[bot]', 'NONE', true],
      ['a provider bot', 'claude[bot]', 'NONE', true],
      ['the LCARS reviewer', 'agent-lcars-reviewer[bot]', 'NONE', false],
      ['the maintainer', 'jlapenna', 'OWNER', false],
    ])(
      'withdraws an approval only from a fleet implementation identity: %s',
      async (_, login, association, withdrawn) => {
        const { deps } = fixture();
        const dismissPullRequestReview = vi.fn().mockResolvedValue(undefined);
        deps.dismissPullRequestReview = dismissPullRequestReview;
        await handleWebhookDelivery(deps, {
          event: 'pull_request_review',
          deliveryId: `approval-${login}`,
          payload: review({ login, association }),
        });
        expect(
          dismissPullRequestReview.mock.calls.map(([call]) => [
            call.repo,
            call.number,
            call.reviewId,
          ]),
        ).toEqual(withdrawn ? [[REPO, 3800, 7]] : []);
      },
    );

    it('retries the delivery when a fleet approval cannot be withdrawn', async () => {
      const { deps } = fixture();
      deps.dismissPullRequestReview = vi
        .fn()
        .mockRejectedValue(new Error('GitHub unavailable'));
      const result = await handleWebhookDelivery(deps, {
        event: 'pull_request_review',
        deliveryId: 'approval-withdrawal-fails',
        payload: review({ login: 'agent-lcars[bot]', association: 'NONE' }),
      });
      expect(result.status).toBe(500);
    });
  });

  it('ignores a delivery with no trigger label', async () => {
    const { deps } = fixture();
    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-1',
      payload: labeledIssuePayload({ label: { name: 'bug' } }),
    });
    expect(result).toEqual({
      status: 200,
      body: { ignored: 'no-trigger-label' },
    });
  });

  it('keeps a projection-only refresh failure retryable', async () => {
    const { deps } = fixture();
    deps.refreshGithubAnchorProjection = vi
      .fn()
      .mockRejectedValue(new Error('projection store unavailable'));

    await expect(
      handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'projection-refresh-retry',
        payload: completeIssuePayload(),
      }),
    ).rejects.toMatchObject({
      name: ProjectionRefreshError.name,
      message: 'Projection refresh failed for issues/projection-refresh-retry',
    });
  });

  it('creates and dispatches a run for a trigger-label delivery', async () => {
    const { deps, calls, store } = fixture();

    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-1',
      payload: labeledIssuePayload(),
    });

    expect(result.status).toBe(200);
    const runId = result.body['runId'] as string;
    expect(runId).toBe(`${REPO}#42/r1`);
    expect(result.body['dispatched']).toBe(true);

    // Queue dispatch stays inside the control plane; GitHub only receives
    // the confirmed dispatch's eyes-reaction/assignee claim projection.
    expect(calls).toHaveLength(2);
    expect(calls.some((call) => call.url.includes('/actions/workflows/'))).toBe(
      false,
    );
    expect(calls.some((c) => c.url.endsWith(`/issues/42/reactions`))).toBe(
      true,
    );
    expect(calls.some((c) => c.url.endsWith(`/issues/42/assignees`))).toBe(
      true,
    );

    const run = await store.readRun(runId);
    expect(run?.state).toBe('running'); // confirmed by the drain
  });

  it('keeps an admitted trigger-label delivery retryable when projection refresh fails', async () => {
    const { deps, store } = fixture();
    deps.refreshGithubAnchorProjection = vi
      .fn()
      .mockRejectedValue(new Error('projection store unavailable'));

    await expect(
      handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'admitted-projection-refresh-retry',
        payload: completeIssuePayload({
          label: { name: 'agent:claude' },
          issue: {
            ...completeIssuePayload().issue,
            labels: [{ name: 'agent:claude' }],
          },
        }),
      }),
    ).rejects.toMatchObject({
      name: ProjectionRefreshError.name,
      message:
        'Projection refresh failed after admission for issues/admitted-projection-refresh-retry',
    });
    // The retry is safe: the first admission is already durable and the same
    // delivery id is idempotent in the orchestrator.
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('treats a redelivery of the same deliveryId as a duplicate, no second run', async () => {
    const { deps, calls } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-1',
      payload: labeledIssuePayload(),
    });
    calls.length = 0;

    const second = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-1',
      payload: labeledIssuePayload(),
    });

    expect(second).toEqual({
      status: 200,
      body: { duplicate: true, runId: first.body['runId'] },
    });
    expect(calls).toHaveLength(0); // no second dispatch attempt
  });

  it('refuses a second different delivery while the task is busy, still one run', async () => {
    const { deps, calls, store } = fixture();
    await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-1',
      payload: labeledIssuePayload(),
    });
    calls.length = 0;

    const second = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'delivery-2',
      payload: labeledIssuePayload(),
    });

    expect(second).toEqual({ status: 200, body: { refused: 'task-busy' } });
    expect(calls).toHaveLength(0);
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('forwards a derived work payload from interpretDelivery to orchestrator.request', async () => {
    const { deps } = fixture();
    const requestSpy = vi.spyOn(deps.orchestrator, 'request');
    await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'd1',
      payload: {
        action: 'labeled',
        repository: { full_name: 'jlapenna/agent-lcars' },
        issue: {
          state: 'open',
          number: 1,
          title: 'T',
          body: 'B',
          labels: [{ name: 'agent:claude' }],
        },
        label: { name: 'agent:claude' },
        sender: { login: 'jlapenna' },
      },
    });
    expect(requestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: 'normal',
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'T',
            description: 'B',
            pipeline: 'claude',
            priority: 'normal',
            target: { repo: 'jlapenna/agent-lcars' },
          },
        },
      }),
    );
  });

  it('resumes an issue session on relabel while keeping the new comment window', async () => {
    const { clock, deps, store } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'first-delivery',
      payload: labeledIssuePayload(),
    });
    const firstId = first.body['runId'] as string;
    expect((await store.readRun(firstId))?.params).toEqual({
      mode: 'implement',
    });
    await deps.orchestrator.report(firstId, { ok: true });
    clock.advanceMinutes(3);
    const archive = {
      source: 'issue-agent',
      agent: 'claude-code',
      sessionId: 'original',
      intentId: firstId,
      lastActivityAt: T0,
      transcriptGcsUri: 'gs://bucket/original.jsonl',
    };
    deps.sessionDocsForRuns = vi.fn().mockResolvedValue([
      archive,
      {
        ...archive,
        sessionId: 'other',
        intentId: REPO + '#99/r1',
        lastActivityAt: clock.now(),
      },
    ]);
    const delivery = {
      event: 'issues',
      deliveryId: 'second-delivery',
      payload: labeledIssuePayload(),
    };
    const second = await handleWebhookDelivery(deps, delivery);
    const run = await store.readRun(second.body['runId'] as string);
    expect(run?.params).toEqual({
      mode: 'implement',
      context: `${GITHUB_COMMENT_WINDOW_CONTEXT_PREFIX}${T0}`,
      resumeSessionId: archive.sessionId,
      resumeTranscriptGcsUri: archive.transcriptGcsUri,
    });
    await deps.orchestrator.report(run?.runId ?? '', { ok: true });
    deps.sessionDocsForRuns = async () => [];
    await handleWebhookDelivery(deps, delivery);
    expect(await store.listRuns(ISSUE)).toHaveLength(2);
    expect((await store.readRun(run?.runId ?? ''))?.params).toEqual(
      run?.params,
    );
  });

  it('uses a later Quick Task label delivery as a redispatch after Work exists', async () => {
    const { deps, store } = fixture();
    const requestId = '11111111-1111-4111-8111-111111111111';
    const payload = labeledIssuePayload({
      issue: {
        state: 'open',
        number: ISSUE.issue,
        title: 'Quick Task',
        body: `Fix this.\n\n${formatQuickTaskMarker({
          requestId,
          digest: 'a'.repeat(64),
        })}`,
      },
    });

    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'quick-task-first-label',
      payload,
    });
    await deps.orchestrator.report(first.body['runId'] as string, { ok: true });

    const second = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'quick-task-relabel',
      payload,
    });

    expect(second).toMatchObject({
      status: 200,
      body: { runId: `${REPO}#${ISSUE.issue}/r2` },
    });
    expect(await store.listRuns(ISSUE)).toMatchObject([
      { requestId: `console-quick-task:${requestId}` },
      { requestId: 'quick-task-relabel' },
    ]);
  });

  it('binds a delayed first Quick Task delivery to settled console Work across a projection retry', async () => {
    const { deps, store } = fixture();
    const requestId = '11111111-1111-4111-8111-111111111111';
    const body = `Fix this.\n\n${formatQuickTaskMarker({
      requestId,
      digest: 'a'.repeat(64),
    })}`;
    const canonicalRequestId = `console-quick-task:${requestId}`;
    const direct = await admitGithubWork(deps, {
      anchor: ISSUE,
      requestId: canonicalRequestId,
      params: { mode: 'implement' },
      work: workPayloadFromGithub({
        title: 'Quick Task',
        body,
        pipeline: 'claude',
        repo: REPO,
        actor: 'jlapenna',
      }),
    });
    if (direct.kind !== 'accepted') throw new Error('expected console run');
    await deps.orchestrator.report(direct.runId, { ok: true });
    let firstProjectionRefresh = true;
    deps.refreshGithubAnchorProjection = vi.fn(async () => {
      if (firstProjectionRefresh) {
        firstProjectionRefresh = false;
        throw new Error('projection store unavailable');
      }
    });
    const delivery = {
      event: 'issues',
      deliveryId: 'delayed-first-quick-task-delivery',
      payload: completeIssuePayload({
        issue: {
          state: 'open',
          number: ISSUE.issue,
          title: 'Quick Task',
          body,
          html_url: `https://github.com/${REPO}/issues/${ISSUE.issue}`,
          updated_at: T0,
          user: { login: 'jlapenna' },
          labels: [{ name: 'agent:claude' }],
          assignees: [],
        },
        label: { name: 'agent:claude' },
      }),
    } as const;

    await expect(handleWebhookDelivery(deps, delivery)).rejects.toMatchObject({
      name: ProjectionRefreshError.name,
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(1);

    await expect(handleWebhookDelivery(deps, delivery)).resolves.toEqual({
      status: 200,
      body: { duplicate: true, runId: direct.runId },
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('acknowledges a changed pipeline label without reassigning immutable Work', async () => {
    const { deps, store } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'first-delivery',
      payload: labeledIssuePayload(),
    });
    await deps.orchestrator.report(first.body['runId'] as string, { ok: true });

    await expect(
      handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'changed-pipeline-label',
        payload: labeledIssuePayload({ label: { name: 'agent:codex' } }),
      }),
    ).resolves.toEqual({
      status: 200,
      body: { refused: 'work-spec-mismatch' },
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
    expect((await store.readTask(ISSUE))?.task.work).toMatchObject({
      spec: { pipeline: 'claude' },
    });
  });

  it('admits a later label after the anchor body was edited, keeping the stored Work text', async () => {
    const { deps, store } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'first-delivery',
      payload: labeledIssuePayload(),
    });
    await deps.orchestrator.report(first.body['runId'] as string, { ok: true });

    const second = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'label-after-body-edit',
      payload: labeledIssuePayload({
        issue: {
          state: 'open',
          number: ISSUE.issue,
          title: 'Issue title (edited)',
          body: 'Issue body, edited after the first run',
        },
      }),
    });

    expect(second).toMatchObject({ status: 200 });
    expect(second.body['runId']).not.toBe(first.body['runId']);
    expect(await store.listRuns(ISSUE)).toHaveLength(2);
    expect((await store.readTask(ISSUE))?.task.work).toMatchObject({
      spec: { title: 'Issue title', description: 'Issue body' },
    });
  });

  it('hands an authorized sole provider label to a fresh queued attempt', async () => {
    const { deps, store, clock } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'first-label',
      payload: labeledIssuePayload({
        issue: { ...labeledIssuePayload().issue, updated_at: T0 },
      }),
    });
    clock.advanceMinutes(1);
    const changed = labeledIssuePayload({
      label: { name: 'agent:opencode' },
      issue: {
        ...labeledIssuePayload().issue,
        updated_at: clock.now(),
        labels: [{ name: 'agent:opencode' }, { name: 'type:feature' }],
      },
    });
    const result = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'switch-label',
      payload: changed,
    });
    expect(result).toMatchObject({ status: 200, body: { dispatched: true } });
    expect(await store.readRun(first.body['runId'] as string)).toMatchObject({
      pipeline: 'claude',
      state: 'canceled',
    });
    expect(await store.readRun(result.body['runId'] as string)).toMatchObject({
      pipeline: 'opencode',
      queue: { state: 'queued' },
      params: { mode: 'implement' },
    });
    expect((await store.readTask(ISSUE))?.task).toMatchObject({
      work: { spec: { pipeline: 'claude' } },
      providerRouting: {
        requestedPipeline: 'opencode',
        effectivePipeline: 'opencode',
        status: 'accepted',
      },
    });
    expect(
      await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'switch-label',
        payload: changed,
      }),
    ).toMatchObject({ body: { duplicate: true } });
    expect(
      await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'stale-label',
        payload: labeledIssuePayload({
          issue: { ...labeledIssuePayload().issue, updated_at: T0 },
        }),
      }),
    ).toMatchObject({ body: { refused: 'stale-provider-request' } });
    expect(await store.listRuns(ISSUE)).toHaveLength(2);
    expect(
      await store.claimQueuedRun({
        pipelines: ['claude', 'opencode'],
        now: clock.now(),
        claimedBy: 'executor',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      }),
    ).toMatchObject({ runId: result.body['runId'], pipeline: 'opencode' });
  });

  it('acknowledges a live-owner handoff refusal and cannot replay it after settlement', async () => {
    const { deps, store, clock } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'owned-first',
      payload: labeledIssuePayload({
        issue: { ...labeledIssuePayload().issue, updated_at: T0 },
      }),
    });
    await store.claimQueuedRun({
      pipelines: ['claude'],
      now: clock.now(),
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
    });
    clock.advanceMinutes(1);
    const request = {
      event: 'issues',
      deliveryId: 'owned-switch',
      payload: labeledIssuePayload({
        label: { name: 'agent:opencode' },
        issue: {
          ...labeledIssuePayload().issue,
          labels: [{ name: 'agent:opencode' }],
          updated_at: clock.now(),
        },
      }),
    };
    const refusal = await handleWebhookDelivery(deps, request);
    expect(refusal).toMatchObject({
      status: 200,
      body: {
        refused: 'run-already-claimed',
        providerRouting: {
          requestedPipeline: 'opencode',
          effectivePipeline: 'claude',
          status: 'refused',
        },
      },
    });
    await deps.orchestrator.report(first.body['runId'] as string, { ok: true });
    expect(await handleWebhookDelivery(deps, request)).toEqual(refusal);
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('an unauthorized label change cannot switch execution provider', async () => {
    const { deps, store, clock } = fixture();
    await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'first-label',
      payload: labeledIssuePayload(),
    });
    clock.advanceMinutes(1);
    expect(
      await handleWebhookDelivery(deps, {
        event: 'issues',
        deliveryId: 'untrusted-switch',
        payload: labeledIssuePayload({
          label: { name: 'agent:opencode' },
          sender: { login: 'outsider' },
          issue: {
            ...labeledIssuePayload().issue,
            updated_at: clock.now(),
            labels: [{ name: 'agent:opencode' }],
          },
        }),
      }),
    ).toMatchObject({
      body: {
        refused: 'unauthorized-provider-switch',
        providerRouting: {
          status: 'refused',
          requestedPipeline: 'opencode',
          effectivePipeline: 'claude',
        },
      },
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
    expect((await store.readTask(ISSUE))?.task.providerRouting?.status).toBe(
      'refused',
    );
  });

  it('preserves ordinary same-provider label redispatch for a non-administrator', async () => {
    const { deps, store, clock } = fixture();
    const first = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'admin-first',
      payload: labeledIssuePayload({
        issue: { ...labeledIssuePayload().issue, updated_at: T0 },
      }),
    });
    await deps.orchestrator.report(first.body['runId'] as string, { ok: true });
    clock.advanceMinutes(1);
    const next = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'member-redispatch',
      payload: labeledIssuePayload({
        sender: { login: 'member' },
        issue: { ...labeledIssuePayload().issue, updated_at: clock.now() },
      }),
    });
    expect(next).toMatchObject({ status: 200, body: { dispatched: true } });
    expect(await store.readRun(next.body['runId'] as string)).toMatchObject({
      pipeline: 'claude',
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(2);
  });

  async function reviewCommand(fork: boolean) {
    const { deps, store } = fixture();
    const head = 'c'.repeat(40);
    deps.readPullRequestReviewState = vi.fn().mockResolvedValue({
      head,
      state: 'OPEN',
      reviewDecision: 'REVIEW_REQUIRED',
      lcarsVerdict: 'none',
      approvedBy: [],
      complete: true,
      fork,
    });
    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: `review-command-${fork}`,
      payload: {
        action: 'created',
        repository: { full_name: REPO },
        issue: {
          state: 'open',
          number: ISSUE.issue,
          title: 'Pull request title',
          body: 'Pull request body',
          pull_request: {
            url: `https://api.github.com/repos/${REPO}/pulls/${ISSUE.issue}`,
          },
        },
        comment: { body: '/review', author_association: 'OWNER' },
        sender: { login: 'jlapenna' },
      },
    });
    return { head, result, store };
  }

  it('binds a /review run to the head it reviews', async () => {
    const { head, result, store } = await reviewCommand(false);
    expect(result).toMatchObject({ status: 200 });
    expect(await store.readActiveRun(ISSUE)).toMatchObject({
      params: { mode: 'review', reviewHead: head },
    });
  });

  it('never reviews a fork pull request from /review', async () => {
    const { result, store } = await reviewCommand(true);
    expect(result).toMatchObject({
      status: 200,
      body: { ignored: 'fork-pull-request' },
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(0);
  });

  it('does not add a comment window to an initial label dispatch or a reply command', async () => {
    const { deps } = fixture();
    const requestSpy = vi.spyOn(deps.orchestrator, 'request');
    await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'reply-delivery',
      payload: {
        action: 'created',
        repository: { full_name: REPO },
        issue: {
          state: 'open',
          number: ISSUE.issue,
          title: 'Issue title',
          body: 'Issue body',
        },
        comment: {
          body: '@claude continue with the new detail',
          author_association: 'OWNER',
        },
        sender: { login: 'jlapenna' },
      },
    });

    expect(requestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          mode: 'reply',
          reply: '@claude continue with the new detail',
        },
      }),
    );
  });

  it('gives a later review-label redispatch the same comment window', async () => {
    const { clock, deps, store } = fixture();
    const reviewPayload = {
      action: 'labeled',
      repository: { full_name: REPO },
      pull_request: {
        state: 'open',
        number: ISSUE.issue,
        title: 'Pull request title',
        body: 'Pull request body',
        labels: [{ name: 'review:codex' }],
      },
      label: { name: 'review:codex' },
      sender: { login: 'jlapenna' },
    };
    const first = await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'first-review-delivery',
      payload: reviewPayload,
    });
    const firstRun = await store.readRun(first.body['runId'] as string);
    expect(firstRun?.params).toEqual({ mode: 'review' });

    await deps.orchestrator.report(firstRun?.runId ?? '', { ok: true });
    clock.advanceMinutes(3);
    const requestSpy = vi.spyOn(deps.orchestrator, 'request');
    await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'second-review-delivery',
      payload: reviewPayload,
    });

    expect(requestSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: {
          mode: 'review',
          context: `${GITHUB_COMMENT_WINDOW_CONTEXT_PREFIX}${T0}`,
        },
      }),
    );
  });
});

describe('handleWebhookDelivery push routing', () => {
  it('ignores an already-queued push without creating work', async () => {
    const { deps } = fixture();
    const refresh = vi.fn().mockResolvedValue(undefined);
    deps.refreshGithubAnchorProjection = refresh;

    const result = await handleWebhookDelivery(deps, {
      event: 'push',
      deliveryId: 'push-routing-delivery',
      payload: {
        ref: 'refs/heads/main',
        after: 'a'.repeat(40),
        repository: { full_name: 'jlapenna/repo-tools' },
        head_commit: { id: 'a'.repeat(40), timestamp: T0 },
      },
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ignored: 'unhandled-event' });
    expect(await deps.store.listLiveRuns()).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('handleWebhookDelivery tagged reply resume routing', () => {
  function taggedCommentPayload(overrides: Record<string, unknown> = {}) {
    return {
      action: 'created',
      repository: { full_name: REPO },
      issue: {
        state: 'open',
        number: ISSUE.issue,
        title: 'Issue title',
        body: 'Issue body',
      },
      comment: {
        body: '@claude Use Firestore.',
        author_association: 'MEMBER',
        html_url: `https://github.com/${REPO}/issues/${ISSUE.issue}#issuecomment-1`,
      },
      sender: { login: 'jlapenna' },
      ...overrides,
    };
  }

  function untaggedCommentPayload(overrides: Record<string, unknown> = {}) {
    return taggedCommentPayload({
      comment: { body: 'Use Firestore.', author_association: 'MEMBER' },
      ...overrides,
    });
  }

  /** Admits and parks `ISSUE` (a trigger-label delivery, then a `park`
   *  report) -- the precondition several cases below share. Not a re-test
   *  of `tagged-reply-resume.ts`'s own gating
   *  (`tagged-reply-resume.test.ts` covers that directly) -- these only
   *  prove `handleWebhookDelivery` routes a `mode: 'reply'` request to it
   *  and back correctly. */
  async function parkedRun(deps: OrchestratorRouteDeps): Promise<string> {
    const runId = await dispatchedRun(deps, 'label-delivery');
    await deps.orchestrator.report(runId, { ok: true, summary: 'park' });
    return runId;
  }

  it('resumes the session when a tagged comment lands on a parked anchor', async () => {
    const { deps, store } = fixture();
    const parkedRunId = await parkedRun(deps);

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'tagged-reply-delivery',
      payload: taggedCommentPayload(),
    });

    expect(result.status).toBe(200);
    expect(result.body['runId']).toBeDefined();
    expect(result.body['runId']).not.toBe(parkedRunId);
    const runs = await store.listRuns(ISSUE);
    expect(runs).toHaveLength(2);
    expect(runs.at(-1)?.params).toMatchObject({
      mode: 'reply',
      reply: '@claude Use Firestore.',
      replyChannel: 'github',
      replyPrincipal: 'github:jlapenna',
    });
  });

  it('refuses an oversized multibyte tagged reply on a parked anchor without admitting or persisting it', async () => {
    const { deps, store } = fixture();
    const parkedRunId = await parkedRun(deps);
    // 50,000 CJK characters fit GitHub's 65,536-character comment limit
    // but exceed the runner's per-reply byte budget.
    const body = `@claude ${'漢'.repeat(50_000)}`;

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'oversized-tagged-reply',
      payload: taggedCommentPayload({
        comment: {
          body,
          author_association: 'MEMBER',
          html_url: `https://github.com/${REPO}/issues/${ISSUE.issue}#issuecomment-9`,
        },
      }),
    });

    expect(result.status).toBe(200);
    expect(result.body['runId']).toBeUndefined();
    const runs = await store.listRuns(ISSUE);
    expect(runs.map((run) => run.runId)).toEqual([parkedRunId]);
    const task = await store.readTask(ISSUE);
    expect(task?.task.activeRunId).toBeUndefined();
  });

  it.each([
    ['/oc', 'opencode'],
    ['/codex', 'codex'],
  ])(
    'honors %s after a Claude quota failure without changing the original spec',
    async (command, pipeline) => {
      const { deps, store } = fixture();
      const runId = await dispatchedRun(deps, 'quota-failed-label');
      await deps.orchestrator.report(runId, {
        ok: false,
        summary: 'provider-limit',
      });
      const payload = taggedCommentPayload();
      payload.comment.body = `${command} Continue the original work with this provider.`;
      const result = await handleWebhookDelivery(deps, {
        event: 'issue_comment',
        deliveryId: `provider-switch-${pipeline}`,
        payload,
      });
      expect(result.status).toBe(200);
      const runs = await store.listRuns(ISSUE);
      expect(runs).toHaveLength(2);
      expect(runs.at(-1)?.pipeline).toBe(pipeline);
      expect(runs.at(-1)?.params?.['resumeSessionId']).toBeUndefined();
      expect((await store.readTask(ISSUE))?.task.work).toMatchObject({
        spec: { pipeline: 'claude' },
      });
    },
  );

  it('refuses busy for a tagged comment while the anchor is still running -- no second run', async () => {
    const { deps, store } = fixture();
    await dispatchedRun(deps, 'label-delivery'); // left running, never reported

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'tagged-reply-while-busy',
      payload: taggedCommentPayload(),
    });

    expect(result).toEqual({ status: 200, body: { refused: 'task-busy' } });
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('still starts work normally for a tagged comment on an issue with no task yet', async () => {
    const { deps, store } = fixture();

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'tagged-reply-fresh-issue',
      payload: taggedCommentPayload(),
    });

    expect(result.status).toBe(200);
    expect(result.body['runId']).toBeDefined();
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('falls through to the ordinary admission for a tagged comment on a canceled anchor', async () => {
    const { deps, store } = fixture();
    const runId = await dispatchedRun(deps, 'label-delivery');
    await deps.orchestrator.cancel(runId);

    // `requestReply` derives `canceled` from the latest run's own state
    // (`deriveItemState`) and declines (`CONFLICT`/`task-closed`), so
    // `attemptTaggedReplyResume` falls through here. `admitGithubWork`'s
    // own admission -- unchanged by this feature, since a tagged comment
    // never reached `requestReply` at all before it -- does not itself
    // gate on a canceled run the way `requestReply` does, so it starts a
    // fresh run exactly as it did before this change existed.
    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'tagged-reply-canceled',
      payload: taggedCommentPayload(),
    });

    expect(result.status).toBe(200);
    expect(result.body['runId']).toBeDefined();
    expect(result.body['runId']).not.toBe(runId);
    expect(await store.listRuns(ISSUE)).toHaveLength(2);
  });

  it('dispatches nothing for an untagged comment on a parked anchor', async () => {
    const { deps, store } = fixture();
    const refresh = vi.fn().mockResolvedValue(undefined);
    deps.refreshGithubAnchorProjection = refresh;
    await parkedRun(deps);

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'untagged-on-parked',
      payload: untaggedCommentPayload(),
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'no-reply-command' },
    });
    expect(refresh).toHaveBeenCalledWith(ISSUE);
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });

  it('dispatches nothing for an untagged comment on an issue with no task at all', async () => {
    const { deps, store } = fixture();

    const result = await handleWebhookDelivery(deps, {
      event: 'issue_comment',
      deliveryId: 'untagged-no-task',
      payload: untaggedCommentPayload(),
    });

    expect(result).toEqual({
      status: 200,
      body: { ignored: 'no-reply-command' },
    });
    expect(await store.listRuns(ISSUE)).toHaveLength(0);
  });
});

describe('handleReconcile', () => {
  it('keeps session reuse when dream observations are present or too large', async () => {
    const { deps } = fixture();
    const row = { repository: 'owner/repo', lastSuccess: T0 };
    const observe = (count: number) =>
      handleReconcile({
        ...deps,
        observeDreams: async () => Array.from({ length: count }, () => row),
      });
    const valid = await observe(1);
    expect(valid.status).toBe(200);
    expect(valid.body).toHaveProperty('sessionReuse');
    expect(valid.body).toHaveProperty('executionExits');
    expect(valid.body).toHaveProperty('dreamSuccesses', [row]);
    const oversized = await observe(33);
    expect(oversized.status).toBe(200);
    expect(oversized.body).toHaveProperty('sessionReuse');
    expect(oversized.body).toHaveProperty('executionExits');
    expect(oversized.body).not.toHaveProperty('dreamSuccesses');
  });

  it('reports repository agent catalog health, and omits it without failing when the read fails', async () => {
    const { deps } = fixture();
    const observation = {
      version: 1 as const,
      observedAt: T0,
      agents: { enabled: 2, vetoed: 0, invalid: 1, unavailable: 0, removed: 0 },
      sources: [{ repository: 'owner/repo', succeededAt: T0 }],
    };
    expect(
      await handleReconcile({
        ...deps,
        observeRepositoryAgents: async () => observation,
      }),
    ).toMatchObject({ status: 200, body: { repositoryAgents: observation } });

    const failed = await handleReconcile({
      ...deps,
      observeRepositoryAgents: async () => {
        throw new Error('firestore unavailable');
      },
    });
    expect(failed.status).toBe(200);
    expect(failed.body).not.toHaveProperty('repositoryAgents');
  });

  it('omits a catalog observation that is invalid on the wire or would overflow the reply', async () => {
    const { deps } = fixture();
    const base = {
      version: 1 as const,
      observedAt: T0,
      agents: { enabled: 0, vetoed: 0, invalid: 0, unavailable: 0, removed: 0 },
    };
    const invalid = await handleReconcile({
      ...deps,
      observeRepositoryAgents: async () => ({
        ...base,
        sources: [{ repository: 'owner/repo+suffix' }],
      }),
    });
    expect(invalid.status).toBe(200);
    expect(invalid.body).not.toHaveProperty('repositoryAgents');

    const huge = await handleReconcile({
      ...deps,
      observeRepositoryAgents: async () => ({
        ...base,
        sources: Array.from({ length: 1000 }, (_, index) => ({
          repository: `owner/${'r'.repeat(80)}${index}`,
          attemptedAt: T0,
        })),
      }),
    });
    expect(huge.status).toBe(200);
    expect(huge.body).not.toHaveProperty('repositoryAgents');
  });

  it('omits a catalog observation still pending at the maintenance deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { deps } = fixture();
      const reply = handleReconcile({
        ...deps,
        // Never settles: the deadline must answer for it.
        observeRepositoryAgents: () =>
          new Promise<never>((resolve) => void resolve),
      });
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await reply;
      expect(result.status).toBe(200);
      expect(result.body).not.toHaveProperty('repositoryAgents');
    } finally {
      vi.useRealTimers();
    }
  });

  it('performs no GitHub lifecycle reads: a closed anchor is caught at claim time, not by a sweep', async () => {
    const { deps, store } = fixture();
    const runId = await dispatchedRun(deps, 'queued-before-close');
    deps.loadIssueLifecycle = vi.fn().mockResolvedValue({
      state: 'closed',
      sourceUpdatedAt: T0,
    });

    const result = await handleReconcile(deps);

    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty('closedAnchorsCanceled');
    expect(deps.loadIssueLifecycle).not.toHaveBeenCalled();
    // The queued run stays queued for the claim route's exact check
    // (runs-router.test.ts) rather than being swept here.
    expect(await store.readRun(runId)).toMatchObject({
      queue: { state: 'queued' },
    });
  });

  it('continues through a backlog larger than one drain batch within a bounded pass', async () => {
    const { deps } = fixture();
    const entries = Array.from({ length: 25 }, (_, index) => `run-${index}`);
    deps.drain = vi.fn(async (limit = 10) => ({
      dispatched: entries.slice(0, limit),
      reported: [],
      failed: [],
    }));

    const result = await handleReconcile(deps);

    expect(result.body['dispatched']).toEqual(entries);
    expect(result.body['outboxProcessed']).toBe(25);
    expect(result.body['outboxContinuationNeeded']).toBe(false);
    expect(deps.drain).toHaveBeenCalledWith(30);
  });

  it('marks an expired run lost, auto-retries it, dispatches the retry, and drains the outcome comment', async () => {
    const { deps, clock, calls, store } = fixture();
    const runId = await claimDispatchedRun(deps, store);
    calls.length = 0;
    clock.advanceMinutes(121); // past the 2-hour lease

    const result = await handleReconcile(deps);

    expect(result.status).toBe(200);
    expect(result.body['lost']).toEqual([runId]);
    const retried = result.body['retried'] as {
      lostRunId: string;
      newRunId: string;
    }[];
    expect(retried).toHaveLength(1);
    expect(retried[0]?.lostRunId).toBe(runId);
    const newRunId = retried[0]?.newRunId as string;
    expect(result.body['dispatched']).toEqual([newRunId]);
    expect(result.body['reported']).toEqual([runId]);

    const run = await store.readRun(runId);
    expect(run?.state).toBe('lost');
    const newRun = await store.readRun(newRunId);
    expect(newRun?.state).toBe('running'); // confirmed by the drain's dispatch
    expect(newRun?.requestId).toBe(`retry:${runId}`);
    expect(newRun?.pipeline).toBe('claude');

    // Queue reconciliation makes no Actions workflow request: only the
    // retry's issue claim projection and the lost run's outcome comment.
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.url).sort()).toEqual(
      [
        `https://api.github.com/repos/${REPO}/issues/${ISSUE.issue}/comments`,
        `https://api.github.com/repos/${REPO}/issues/${ISSUE.issue}/reactions`,
        `https://api.github.com/repos/${REPO}/issues/${ISSUE.issue}/assignees`,
      ].sort(),
    );
    expect(calls.some((call) => call.url.includes('/actions/workflows/'))).toBe(
      false,
    );
    const commentCall = calls.find((c) => c.url.includes('/comments'));
    const commentBody = JSON.parse(String(commentCall?.init.body)) as {
      body: string;
    };
    expect(commentBody.body).toContain(newRunId);
    expect(commentBody.body).toContain('attempt 2 of 3');
  });
});

it('starts independent maintenance and waits for credential observations before returning', async () => {
  const { deps } = fixture();
  let finishModel: (() => void) | undefined;
  let finishJobs: (() => void) | undefined;
  let finishObservation: (() => void) | undefined;
  const observation = {
    version: 1 as const,
    observedAt: '2026-11-05T00:00:00Z',
    configured: false,
    metadataAvailable: false,
    dependency: 'disabled' as const,
  };
  const observe = vi.fn(
    () =>
      new Promise<typeof observation>((resolve) => {
        finishObservation = () => resolve(observation);
      }),
  );
  const model = vi.fn(
    (_deadline: number) =>
      new Promise<void>((resolve) => {
        finishModel = resolve;
      }),
  );
  const jobs = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishJobs = resolve;
      }),
  );
  const maintenance = handleReconcile({
    ...deps,
    executeModelWork: model,
    executeRepositoryJobs: jobs,
    observeJobCredentials: observe,
  });
  await vi.waitFor(() => expect(jobs).toHaveBeenCalledOnce());
  expect(model).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledOnce();
  expect(jobs).toHaveBeenCalledWith(
    model.mock.calls[0]?.[0],
    expect.any(Function),
  );
  let completed = false;
  void maintenance.then(() => {
    completed = true;
  });
  finishJobs?.();
  await Promise.resolve();
  expect(completed).toBe(false);
  finishModel?.();
  await Promise.resolve();
  expect(completed).toBe(false);
  finishObservation?.();
  expect(await maintenance).toMatchObject({
    status: 200,
    body: { jobCredentials: observation },
  });
});

it('refreshes the job catalog during a slow PR remediation sweep and schedules after the drain', async () => {
  const { deps } = fixture();
  const order: string[] = [];
  let finishSweep!: () => void;
  const maintenance = handleReconcile({
    ...deps,
    refreshRepositoryJobs: async () => {
      order.push('refresh');
    },
    reconcileOpenPullRequestRemediations: () =>
      new Promise<void>((resolve) => {
        finishSweep = resolve;
      }),
    drain: async (limit) => {
      order.push('drain');
      return deps.drain(limit);
    },
    executeRepositoryJobs: async (_deadline, refreshed) => {
      await refreshed();
      order.push('schedule');
    },
  });
  await vi.waitFor(() => expect(finishSweep).toBeDefined());
  expect(order).toEqual(['refresh']);
  finishSweep();
  expect(await maintenance).toMatchObject({ status: 200 });
  expect(order).toEqual(['refresh', 'drain', 'schedule']);
});
it('counts the sweep dispatch in the tick reply when scheduled admission also drains', async () => {
  const { deps, orchestrator } = fixture();
  const enqueued = Promise.withResolvers<string>();
  async function queueRemediation() {
    const request = await orchestrator.request({
      taskId: ISSUE,
      requestId: 'sweep',
      pipeline: 'claude',
      work: { spec: { title: 'Remediate a pull request' } },
    });
    if (isRefusal(request)) throw new Error(request.reason);
    return decidedRun(request).runId;
  }
  const result = await handleReconcile({
    ...deps,
    reconcileOpenPullRequestRemediations: async () => {
      enqueued.resolve(queueRemediation());
      await enqueued.promise;
    },
    executeRepositoryJobs: async () => {
      // A due job drains the same outbox as soon as the sweep queues work.
      await enqueued.promise;
      await deps.drain();
    },
  });

  expect(result.body['dispatched']).toEqual([await enqueued.promise]);
  expect(result.body['outboxProcessed']).toBe(1);
});

it('fails the tick when the job catalog refresh fails', async () => {
  const { deps } = fixture();
  const response = await handleReconcile({
    ...deps,
    refreshRepositoryJobs: async () => {
      throw new Error('store unavailable');
    },
    executeRepositoryJobs: (_deadline, refreshed) => refreshed(),
  });
  expect(response.status).toBe(500);
});

it.each([
  ['rejects', () => Promise.reject(new Error('store unavailable'))],
  [
    'throws before returning a promise',
    () => {
      throw new Error('malformed App key');
    },
  ],
])('waits for the job catalog refresh when the drain %s', async (_, drain) => {
  const { deps } = fixture();
  let finishRefresh!: () => void;
  let settled = false;
  const maintenance = handleReconcile({
    ...deps,
    drain,
    refreshRepositoryJobs: () =>
      new Promise<void>((resolve) => {
        finishRefresh = resolve;
      }),
  }).finally(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(finishRefresh).toBeDefined());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
  finishRefresh();
  expect((await maintenance).status).toBe(500);
});

describe('handleWebhookDelivery cross-model PR review and quota fallback', () => {
  it('does not turn a sticky operator review label into a later head request', async () => {
    const { deps, store } = fixture();
    const anchor = { repo: REPO, issue: 2197 };
    const head = 'a'.repeat(40);
    const delivery = (action: string, deliveryId: string, sha: string) =>
      handleWebhookDelivery(deps, {
        event: 'pull_request',
        deliveryId,
        payload: {
          action,
          repository: { full_name: REPO },
          sender: { login: 'jlapenna' },
          label: { name: 'review' },
          pull_request: {
            state: 'open',
            draft: false,
            number: anchor.issue,
            title: 'Review label test',
            body: 'Read the exact head.',
            user: { login: 'jlapenna' },
            head: { ref: 'review-label-test', sha, repo: { full_name: REPO } },
            labels: [{ name: 'review' }],
          },
        },
      });
    vi.stubEnv('AGENT_LCARS_CODE_REVIEWS_ENABLED', 'false');
    vi.stubEnv('AGENT_LCARS_ADMIN_GITHUB_LOGINS', 'jlapenna');
    vi.stubEnv('AGENT_LCARS_MANUAL_REVIEW_LABELS_ENABLED', 'true');
    try {
      expect(await delivery('labeled', 'new-label', head)).toMatchObject({
        status: 200,
        body: { runId: `${REPO}#${anchor.issue}/r1` },
      });
      expect(
        await delivery('synchronize', 'head-moved', 'b'.repeat(40)),
      ).toEqual({
        status: 200,
        body: { ignored: 'code-reviews-disabled' },
      });
      expect(await store.listRuns(anchor)).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('routes a Codex PR to Claude review and falls back to Antigravity, then Codex, on provider-limit', async () => {
    const { deps, store } = fixture(
      (s, clock) => new Orchestrator(s, clock, providerFallbackAuthority),
    );
    const prTask: TaskId = { repo: REPO, issue: 90 };

    const reviewResponse = await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'codex-pr-opened-review',
      payload: {
        action: 'opened',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          draft: false,
          number: prTask.issue,
          title: 'feat: codex change',
          body: 'Implemented by Codex.',
          user: { login: 'agent-lcars[bot]', type: 'Bot' },
          head: { ref: 'codex/issue-90', sha: 'a'.repeat(40) },
          labels: [],
        },
        sender: { login: 'agent-lcars[bot]' },
      },
    });

    expect(reviewResponse).toEqual({
      status: 200,
      body: { runId: `${REPO}#90/r1`, dispatched: true },
    });
    const firstRun = await store.readRun(`${REPO}#90/r1`);
    expect(firstRun).toMatchObject({
      pipeline: 'claude',
      params: {
        mode: 'review',
        reviewHead: 'a'.repeat(40),
        reviewIntent: 'automatic-current-head',
      },
      providerFallback: {
        principal: 'svc:github-pr-review',
        allowedPipelines: ['agy', 'opencode', 'codex'],
      },
    });

    const settled = await deps.orchestrator.report(`${REPO}#90/r1`, {
      ok: false,
      summary: 'provider-limit',
    });
    expect(settled).toMatchObject({
      additionalRuns: [
        expect.objectContaining({
          runId: `${REPO}#90/r2`,
          pipeline: 'agy',
          params: {
            mode: 'review',
            reviewHead: 'a'.repeat(40),
            reviewIntent: 'automatic-current-head',
          },
        }),
      ],
    });

    // OpenCode, a different model on the local lane, reviews before the
    // author's own model (#3701).
    const agySettled = await deps.orchestrator.report(`${REPO}#90/r2`, {
      ok: false,
      summary: 'provider-limit',
    });
    expect(agySettled).toMatchObject({
      additionalRuns: [
        expect.objectContaining({
          runId: `${REPO}#90/r3`,
          pipeline: 'opencode',
          params: {
            mode: 'review',
            reviewHead: 'a'.repeat(40),
            reviewIntent: 'automatic-current-head',
          },
          providerFallback: expect.objectContaining({
            attemptedPipelines: ['claude', 'agy', 'opencode'],
          }),
        }),
      ],
    });

    // With every opposite model limited, the authoring model reviews last.
    const opencodeSettled = await deps.orchestrator.report(`${REPO}#90/r3`, {
      ok: false,
      summary: 'provider-limit',
    });
    expect(opencodeSettled).toMatchObject({
      additionalRuns: [
        expect.objectContaining({
          runId: `${REPO}#90/r4`,
          pipeline: 'codex',
          params: {
            mode: 'review',
            reviewHead: 'a'.repeat(40),
            reviewIntent: 'automatic-current-head',
          },
          providerFallback: expect.objectContaining({
            attemptedPipelines: ['claude', 'agy', 'opencode', 'codex'],
          }),
        }),
      ],
    });
  });

  it('moves a review off a provider already in cooldown at admission, not at the next maintenance pass', async () => {
    const { deps, store } = fixture(
      (s, clock) => new Orchestrator(s, clock, providerFallbackAuthority),
    );
    const opened = (issue: number, deliveryId: string) =>
      handleWebhookDelivery(deps, {
        event: 'pull_request',
        deliveryId,
        payload: {
          action: 'opened',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: issue,
            title: 'feat: codex change',
            body: 'Implemented by Codex.',
            user: { login: 'agent-lcars[bot]', type: 'Bot' },
            head: { ref: `codex/issue-${issue}`, sha: 'b'.repeat(40) },
            labels: [],
          },
          sender: { login: 'agent-lcars[bot]' },
        },
      });

    // Claude reports a quota stop, which opens its provider cooldown.
    await opened(93, 'codex-pr-93');
    await deps.orchestrator.report(`${REPO}#93/r1`, {
      ok: false,
      summary: 'provider-limit',
    });

    // The next Codex PR's review would pick Claude first; admission moves it
    // to Antigravity immediately instead of leaving it queued on Claude.
    await opened(94, 'codex-pr-94');
    expect(await store.readRun(`${REPO}#94/r1`)).toMatchObject({
      pipeline: 'claude',
      state: 'canceled',
    });
    expect(await store.readRun(`${REPO}#94/r2`)).toMatchObject({
      pipeline: 'agy',
      params: { mode: 'review' },
      queue: { state: 'queued' },
    });
  });

  it('resolves an Antigravity PR author from its attempt-claim run in the store even under shared agent-lcars[bot] login', async () => {
    const { deps, store } = fixture(
      (s, clock) => new Orchestrator(s, clock, providerFallbackAuthority),
    );

    const agyImplement = await handleWebhookDelivery(deps, {
      event: 'issues',
      deliveryId: 'agy-implement-delivery',
      payload: {
        action: 'labeled',
        repository: { full_name: REPO },
        issue: {
          state: 'open',
          number: 91,
          title: 'Fix widget',
          body: 'Please fix widget.',
          labels: [{ name: 'agent:agy' }],
        },
        label: { name: 'agent:agy' },
        sender: { login: 'jlapenna' },
      },
    });
    expect(agyImplement.body['runId']).toBe(`${REPO}#91/r1`);

    const prReview = await handleWebhookDelivery(deps, {
      event: 'pull_request',
      deliveryId: 'agy-pr-opened-delivery',
      payload: {
        action: 'opened',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          draft: false,
          number: 92,
          title: 'fix: widget (#91)',
          body: 'Fixes #91\n\n<!-- attempt-claim:g1:jlapenna/agent-lcars#91/r1 -->',
          user: { login: 'agent-lcars[bot]', type: 'Bot' },
          head: { ref: 'fix/widget', sha: 'd'.repeat(40) },
          labels: [],
        },
        sender: { login: 'agent-lcars[bot]' },
      },
    });

    expect(prReview).toEqual({
      status: 200,
      body: { runId: `${REPO}#92/r1`, dispatched: true },
    });
    const reviewRun = await store.readRun(`${REPO}#92/r1`);
    expect(reviewRun).toMatchObject({
      pipeline: 'claude',
      params: { mode: 'review' },
      providerFallback: {
        principal: 'svc:github-pr-review',
        allowedPipelines: ['codex', 'opencode', 'agy'],
      },
    });
  });
});

it('does not automatically review a held requested draft that someone marks ready', async () => {
  const { deps, store, orchestrator } = fixture();
  const workId = '01MARDZX8A0RAWT8HPPZ4GW7ED';
  const head = 'a'.repeat(40);
  const requested = await orchestrator.request({
    taskId: { workId },
    requestId: 'draft',
    pipeline: 'claude',
    params: { mode: 'implement' },
    work: {
      origin: { principal: 'user:jlapenna', channel: 'api' },
      spec: {
        title: 'Draft',
        description: 'Prepare it',
        pipeline: 'claude',
        target: { repo: REPO },
        deliverable: 'draft-pull-request',
      },
    },
  });
  if (isRefusal(requested)) throw Error(requested.reason);
  const run = decidedRun(requested);
  await orchestrator.report(
    run.runId,
    { ok: true, summary: 'pull-request' },
    undefined,
    undefined,
    {
      runId: run.runId,
      repo: REPO,
      number: 7,
      baseRef: 'main',
      head,
      state: 'waiting',
      observedAt: T0,
      hold: { kind: 'draft', releasePrincipal: 'user:jlapenna' },
    },
  );
  const result = await handleWebhookDelivery(deps, {
    event: 'pull_request',
    deliveryId: 'ready-held-draft',
    payload: {
      action: 'ready_for_review',
      repository: { full_name: REPO },
      sender: { login: 'jlapenna' },
      pull_request: {
        state: 'open',
        draft: false,
        number: 7,
        title: 'Draft',
        body: 'Prepare it',
        user: { login: 'agent-lcars[bot]' },
        head: { sha: head, ref: 'draft', repo: { full_name: REPO } },
        labels: [],
        updated_at: T0,
      },
    },
  });
  expect(result).toEqual({
    status: 200,
    body: { ignored: 'draft-delivery-held' },
  });
  expect(await store.listRuns({ repo: REPO, issue: 7 })).toEqual([]);
});

describe('early automatic review supersession', () => {
  it.each([
    { name: 'confirmed new head', marked: true },
    { name: 'stale event', stale: true, marked: false },
    { name: 'lagging live head', lagging: true, marked: false },
    { name: 'unknown live read', unknown: true, marked: false },
    { name: 'closed PR', closed: true, marked: false },
    { name: 'fork', fork: true, marked: false },
    { name: 'manual or legacy intent', manual: true, marked: false },
    { name: 'missing source clock', missingClock: true, marked: false },
  ])('handles $name without transferring the claim', async (scenario) => {
    const { deps, store, orchestrator, clock } = fixture();
    const OLD = 'a'.repeat(40);
    const NEW = 'b'.repeat(40);
    const request = await orchestrator.request({
      taskId: ISSUE,
      requestId: 'automatic-old-head',
      pipeline: 'claude',
      work: workPayloadFromGithub({
        title: 'Review',
        body: 'Original request',
        pipeline: 'claude',
        repo: REPO,
        actor: 'jlapenna',
      }),
      params: {
        mode: 'review',
        reviewHead: OLD,
        ...('manual' in scenario
          ? {}
          : { reviewIntent: 'automatic-current-head' }),
      },
    });
    if (isRefusal(request)) throw new Error(request.reason);
    const { runId } = decidedRun(request);
    await store.enqueueRun({ runId, now: T0 });
    await orchestrator.confirmDispatch(runId);
    await store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: 'runner',
      claimedBySubject: 'executor',
      tokenHash: 'c'.repeat(64),
    });
    clock.advanceMinutes(1);
    const read = vi.fn(async () => {
      if ('unknown' in scenario) throw new Error('GitHub unavailable');
      return {
        head: 'lagging' in scenario ? OLD : NEW,
        state: 'closed' in scenario ? 'CLOSED' : 'OPEN',
        fork: 'fork' in scenario,
        reviewDecision: 'REVIEW_REQUIRED',
        lcarsVerdict: 'none' as const,
        approvedBy: [],
        complete: true,
      };
    });
    const result = await handleWebhookDelivery(
      { ...deps, readPullRequestReviewState: read },
      {
        event: 'pull_request',
        deliveryId: 'new-head',
        payload: {
          action: 'synchronize',
          repository: { full_name: REPO },
          sender: { login: 'jlapenna' },
          pull_request: {
            state: 'open',
            draft: false,
            number: ISSUE.issue,
            title: 'Review',
            body: 'Original request',
            user: { login: 'jlapenna' },
            labels: [],
            head: { ref: 'feature', sha: NEW, repo: { full_name: REPO } },
            ...('missingClock' in scenario
              ? {}
              : {
                  updated_at:
                    'stale' in scenario
                      ? new Date(Date.parse(T0) - 1000).toISOString()
                      : clock.now(),
                }),
          },
        },
      },
    );
    expect(result.status).toBe(200);
    const current = (await store.readRun(runId))!;
    expect(current.reviewSuperseded).toEqual(
      scenario.marked ? { head: NEW, observedAt: clock.now() } : undefined,
    );
    expect((await store.readTask(ISSUE))?.task.activeRunId).toBe(runId);
    expect(await store.listRuns(ISSUE)).toHaveLength(1);
  });
});
