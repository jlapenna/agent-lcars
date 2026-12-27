// @vitest-environment node
import { createHash } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';

import { hashRunToken } from './run-token';
import {
  interact,
  interactionsHandler,
  reconcileInteractions,
  resumeEarlyAnswer,
} from './work-interactions-router';
import type { WorkContext } from './work-mint';
import { requestReply } from './work-reply';

vi.mock('./work-reply', () => ({ requestReply: vi.fn() }));
const { docs, fakeDb } = vi.hoisted(() => {
  const store = new Map<string, Record<string, unknown>>();
  function snapshot(path: string) {
    return {
      id: path.slice(path.lastIndexOf('/') + 1),
      get: (key: string) => store.get(path)?.[key],
      ref: {
        update: async (change: object) =>
          store.set(path, { ...store.get(path), ...change }),
      },
    };
  }
  function collection(name: string) {
    return {
      doc: (key: string) => ({
        path: name + '/' + key,
        get: async () => snapshot(name + '/' + key),
        collection: (child: string) =>
          collection(name + '/' + key + '/' + child),
      }),
      where: (field: string, op: string) => ({
        limit: () => ({
          get: async () => ({
            docs: [...store]
              .filter(
                ([path, data]) =>
                  op === '==' &&
                  path.startsWith(name + '/') &&
                  path.split('/').length === 2 &&
                  data[field] === true,
              )
              .map(([path]) => snapshot(path)),
          }),
        }),
      }),
    };
  }
  type Ref = { path: string };
  const tx = {
    get: async ({ path }: Ref) => ({
      exists: store.has(path),
      data: () => store.get(path),
      get: (field: string) => store.get(path)?.[field],
    }),
    set: ({ path }: Ref, data: Record<string, unknown>) =>
      store.set(path, data),
    create: ({ path }: Ref, data: Record<string, unknown>) => {
      if (store.has(path)) throw new Error('already exists: ' + path);
      store.set(path, data);
    },
  };
  return {
    docs: store,
    fakeDb: {
      collection,
      runTransaction: <T>(fn: (transaction: typeof tx) => T) => fn(tx),
    },
  };
});
vi.mock('@google-cloud/firestore', () => ({
  Firestore: class {
    collection = fakeDb.collection;
    runTransaction = fakeDb.runTransaction;
  },
}));
vi.mock('./work-slack', async (original) => ({
  ...(await original<typeof import('./work-slack')>()),
  interactionDb: () => fakeDb,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(requestReply).mockReset();
  docs.clear();
});
const id = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const runId = 'work:' + id + '/r1';
const now = '2026-12-01T00:00:00Z';
const repo = 'jlapenna/agent-lcars';
const operator = {
  principal: 'user:jlapenna',
  subject: 'github:jlapenna',
  via: 'session',
  pipelines: ['codex'],
  scopes: new Set(['work.operator']),
};
async function send(body: object, auth: object) {
  const result = await interactionsHandler.handle(
    new Request('https://lcars.test/api/work/v1/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {
      prefix: '/api/work/v1',
      context: { ...auth, now: () => new Date(now) } as WorkContext,
    },
  );
  if (!result.response) throw new Error('unmatched interaction');
  return { status: result.response.status, data: await result.response.json() };
}
it('round trips the shared API through real run schemas and the active token gate', async () => {
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  const task = { workId: id };
  const work = {
    origin: { principal: operator.principal, channel: 'console' },
    spec: {
      target: { repo },
      title: 'Task',
      description: 'Request',
      pipeline: 'codex',
    },
  };
  docs.set('orchestrator-tasks/' + encodeURIComponent('work:' + id), {
    revision: 1,
    task: {
      task,
      activeRunId: runId,
      runCount: 1,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  docs.set('orchestrator-runs/' + encodeURIComponent(runId), {
    task,
    runId,
    requestId: id,
    requestSource: 'caller',
    events: [],
    state: 'running',
    pipeline: 'codex',
    createdAt: now,
    updatedAt: now,
    leaseExpiresAt: '2026-12-01T01:00:00Z',
    queue: { state: 'claimed', tokenHash: hashRunToken('active') },
  });
  const form = {
    requestId: 'test',
    prompt: 'Which day?',
    fields: [{ id: 'day', kind: 'date', label: 'Day', required: true }],
  };
  const agent = { bearerToken: 'active' };
  const say = {
    op: 'say',
    runId,
    requestId: 'step1',
    text: 'Report ready',
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'step1',
        catalogId: 'lcars.jlapenna.net:present/v1',
        components: [
          { id: 'root', component: 'Column', children: ['report'] },
          {
            id: 'report',
            component: 'Link',
            text: 'Report',
            url: 'https://example.org/report',
          },
        ],
      },
    },
  };
  expect((await send(say, agent)).data).toMatchObject({
    presentation: {
      components: [
        { id: 'root', component: 'Column', children: ['report'] },
        {
          id: 'report',
          component: 'Link',
          text: 'Report',
          url: 'https://example.org/report',
        },
      ],
    },
  });
  expect(
    (await send({ ...say, requestId: 'step2', text: 'Latest' }, agent)).status,
  ).toBe(200);
  expect(
    (
      await send(
        {
          op: 'say',
          runId,
          requestId: 'legacy',
          text: 'Legacy',
          blocks: [
            {
              kind: 'deliverable',
              url: 'https://example.org/report',
              title: 'Report',
              description: 'Summary',
            },
          ],
        },
        agent,
      )
    ).status,
  ).toBe(400);
  expect((await send({ ...say, surface: undefined }, agent)).status).toBe(409);
  expect((await send(say, agent)).data).toMatchObject({ update: 'Latest' });
  const ask = { op: 'ask', runId, form };
  expect((await send(ask, { bearerToken: 'expired' })).status).toBe(403);
  expect((await send(ask, agent)).status).toBe(200);
  expect((await send({ op: 'read', id }, {})).status).toBe(403);
  const view = await send({ op: 'read', id }, { principal: operator });
  expect(view.data).toMatchObject({ id, form });
  const answer = {
    op: 'answer',
    runId,
    id,
    questionId: 'test',
    requestId: 'one',
    values: { day: '2027-01-04' },
  };
  expect((await send(answer, { principal: operator })).status).toBe(200);
  expect(
    (await send({ ...answer, requestId: 'two' }, { principal: operator }))
      .status,
  ).toBe(409);
  expect((await send({ op: 'inbox', runId }, agent)).data).toMatchObject({
    values: answer.values,
  });
  expect(docs.get('work-interactions/' + id)?.['pending']).toBe(true);
  expect((await send({ op: 'inbox', runId, ack: 'test' }, agent)).status).toBe(
    200,
  );
  expect(docs.get('work-interactions/' + id)?.['pending']).toBe(false);
});
it('denies a mismatched repository before allocating a Slack binding', async () => {
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      app: 'A',
      team: 'T',
      routes: [
        {
          channel: 'C',
          repo,
          pipeline: 'codex',
          users: { U: 'user:jlapenna' },
        },
      ],
    }),
  );
  const principal = {
    ...operator,
    principal: 'svc:lcars-slack-jlapenna',
    via: 'slack',
    channel: 'slack',
    scopes: new Set(['slack.interact']),
  };
  const input = {
    op: 'slack-root',
    app: 'A',
    team: 'T',
    user: 'U',
    channel: 'C',
    repo: 'another/repo',
    root: '1.000002',
    text: 'Task',
  };
  expect((await send(input, { principal })).status).toBe(403);
  expect(
    (
      await send(
        { ...input, repo },
        { principal: { ...principal, via: 'google' } },
      )
    ).status,
  ).toBe(403);
  expect(docs.size).toBe(0);
});

it('keys a question on a GitHub issue by its task and resumes only a queued park', async () => {
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  const issue = repo + '#12';
  const issueRun = issue + '/r1';
  const task = { repo, issue: 12 };
  const runPath = 'orchestrator-runs/' + encodeURIComponent(issueRun);
  const taskPath = 'orchestrator-tasks/' + encodeURIComponent(issue);
  const record = 'work-interactions/' + encodeURIComponent(issue);
  const work = {
    origin: { principal: 'github:jlapenna', channel: 'github' },
    spec: {
      target: { repo },
      title: 'Task',
      description: 'Request',
      pipeline: 'codex',
    },
  };
  const owner = { task, runCount: 1, consecutiveLost: 0, updatedAt: now, work };
  const run = {
    task,
    runId: issueRun,
    requestId: 'one',
    requestSource: 'caller',
    events: [],
    state: 'running',
    pipeline: 'codex',
    createdAt: now,
    updatedAt: now,
    leaseExpiresAt: '2026-12-01T01:00:00Z',
    params: { mode: 'review' },
    queue: { state: 'claimed', tokenHash: hashRunToken('active') },
  };
  docs.set(taskPath, {
    revision: 1,
    task: { ...owner, activeRunId: issueRun },
  });
  docs.set(runPath, run);
  const form = {
    requestId: 'test',
    prompt: 'Which day?',
    fields: [{ id: 'day', kind: 'date', label: 'Day', required: true }],
  };
  const agent = { bearerToken: 'active' };
  const ask = { op: 'ask', runId: issueRun, form };
  expect((await send(ask, agent)).status).toBe(403);
  docs.set(runPath, { ...run, params: { mode: 'implement' } });
  expect((await send(ask, agent)).status).toBe(200);

  docs.set(taskPath, { revision: 2, task: owner });
  const parked = {
    ...run,
    state: 'finished',
    result: { ok: true, summary: 'park' },
  };
  docs.set(runPath, parked);
  let labels: string[] = [];
  let anchorState = 'open';
  const grant = {
    principal: operator.principal,
    pipelines: ['codex'],
    scopes: ['work.operator'],
  };
  const person = {
    principal: operator,
    grants: () => [grant],
    runtime: {
      store: {
        readTask: async () => ({ task: owner }),
        readRun: async () => parked,
        readGithubAnchorProjection: async () => ({
          state: anchorState,
          labels,
        }),
      },
    },
  };
  const read = await send({ op: 'read', id: issue }, person);
  expect(read.data).toMatchObject({ id: issue, runId: issueRun, form });
  const answer = {
    op: 'answer',
    runId: issueRun,
    id: issue,
    questionId: 'test',
    requestId: 'one',
    values: { day: '2027-01-04' },
  };
  // Off the queue: refused before anything is saved.
  expect((await send(answer, person)).status).toBe(409);
  expect(docs.get(record)?.['record']).not.toHaveProperty('answer');
  labels = ['status:needs-human'];
  vi.mocked(requestReply).mockResolvedValue({
    ok: true,
    runId: issue + '/r2',
    resumed: true,
  });
  expect((await send(answer, person)).data).toMatchObject({
    continuation: issue + '/r2',
  });
  expect(vi.mocked(requestReply).mock.lastCall?.[1]).toMatchObject({
    task,
    expectedParkedRunId: issueRun,
    validatedAnswer: true,
  });

  // An answer given just before the park waits for the label, not forever.
  const reconcile = (at: string) =>
    reconcileInteractions({
      ...person,
      now: () => new Date(at),
    } as unknown as WorkContext);
  labels = [];
  vi.mocked(requestReply).mockResolvedValue({
    ok: false,
    code: 'CONFLICT',
    message: 'stale',
  });
  await reconcile('2026-12-01T00:10:00Z');
  expect(docs.get(record)?.['pending']).toBe(true);
  await reconcile('2026-12-01T02:00:00Z');
  expect(docs.get(record)?.['pending']).toBe(false);

  // A closed item can keep its label, and its answer still stops retrying.
  docs.set(record, { ...docs.get(record), pending: true });
  labels = ['status:needs-human'];
  await reconcile('2026-12-01T02:00:00Z');
  expect(docs.get(record)?.['pending']).toBe(true);
  anchorState = 'closed';
  await reconcile('2026-12-01T02:00:00Z');
  expect(docs.get(record)?.['pending']).toBe(false);
});

it('resumes a parked run at once when it was answered while still running', async () => {
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  const task = { workId: id };
  const owner = {
    task,
    runCount: 1,
    consecutiveLost: 0,
    updatedAt: now,
    work: {
      origin: { principal: operator.principal, channel: 'console' },
      spec: {
        target: { repo },
        title: 'Task',
        description: 'Request',
        pipeline: 'codex',
      },
    },
  };
  const live = {
    task,
    runId,
    requestId: id,
    requestSource: 'caller',
    events: [],
    state: 'running',
    pipeline: 'codex',
    createdAt: now,
    updatedAt: now,
    leaseExpiresAt: '2026-12-01T01:00:00Z',
    queue: { state: 'claimed', tokenHash: hashRunToken('active') },
  };
  docs.set('orchestrator-tasks/' + encodeURIComponent('work:' + id), {
    revision: 1,
    task: { ...owner, activeRunId: runId },
  });
  docs.set('orchestrator-runs/' + encodeURIComponent(runId), live);
  let run: object = live;
  const person = {
    principal: operator,
    now: () => new Date(now),
    grants: () => [
      {
        principal: operator.principal,
        pipelines: ['codex'],
        scopes: ['work.operator'],
      },
    ],
    runtime: {
      store: {
        readTask: async () => ({ task: owner }),
        readRun: async () => run,
      },
    },
  };
  const form = {
    requestId: 'test',
    prompt: 'Which day?',
    fields: [{ id: 'day', kind: 'date', label: 'Day', required: true }],
  };
  await send({ op: 'ask', runId, form }, { bearerToken: 'active' });
  const resume = () =>
    resumeEarlyAnswer(person as unknown as WorkContext, runId);
  const parked = {
    ...live,
    state: 'finished',
    result: { ok: true, summary: 'park' },
  };
  // Parked without an answer: nothing to resume.
  run = parked;
  await resume();
  expect(requestReply).not.toHaveBeenCalled();

  run = live;
  const answer = {
    op: 'answer',
    runId,
    id,
    questionId: 'test',
    requestId: 'one',
    values: { day: '2027-01-04' },
  };
  expect((await send(answer, person)).status).toBe(200);
  expect(requestReply).not.toHaveBeenCalled();

  run = parked;
  vi.mocked(requestReply).mockResolvedValue({
    ok: true,
    runId: 'work:' + id + '/r2',
    resumed: true,
  });
  await resume();
  await resume();
  expect(requestReply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(requestReply).mock.lastCall?.[1]).toMatchObject({
    task,
    expectedParkedRunId: runId,
    validatedAnswer: true,
  });
});

it('scopes slack-view pullRequest projection to the current run and merged deliverables', async () => {
  vi.stubEnv('PROJECT_ID', 'test-project');
  vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', 'test-db');
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      app: 'A',
      team: 'T',
      routes: [
        {
          channel: 'C',
          repo,
          pipeline: 'codex',
          users: { U: 'user:jlapenna' },
        },
      ],
    }),
  );
  const thread = 'T/C/1.000010';
  const threadKey = createHash('sha256')
    .update('A/' + thread)
    .digest('hex');
  docs.set('slack-threads/' + threadKey, {
    id,
    actor: operator.principal,
    thread,
    app: 'A',
    repo,
  });
  const task = { workId: id };
  const taskPath = 'orchestrator-tasks/' + encodeURIComponent('work:' + id);
  const run1Path = 'orchestrator-runs/' + encodeURIComponent(runId);
  const run2 = 'work:' + id + '/r2';
  const run2Path = 'orchestrator-runs/' + encodeURIComponent(run2);
  const work = {
    origin: {
      principal: 'svc:lcars-slack-jlapenna',
      channel: 'slack',
      thread,
    },
    spec: {
      target: { repo },
      title: 'Task',
      description: 'Request',
      pipeline: 'codex',
    },
  };
  const baseRun = {
    task,
    runId,
    requestId: id,
    requestSource: 'caller',
    events: [],
    state: 'finished',
    pipeline: 'codex',
    createdAt: now,
    updatedAt: now,
    leaseExpiresAt: '2026-12-01T01:00:00Z',
    result: {
      ok: true,
      summary: 'pull-request',
      ref: 'https://github.com/jlapenna/agent-lcars/pull/4480',
    },
  };
  const auth = {
    principal: {
      principal: 'svc:lcars-slack-jlapenna',
      subject: 'svc:lcars-slack-jlapenna',
      via: 'slack',
      channel: 'slack',
      pipelines: ['codex'],
      scopes: new Set(['slack.interact']),
    },
  };
  const query = {
    op: 'slack-view' as const,
    app: 'A',
    team: 'T',
    channel: 'C',
    root: '1.000010',
    repo,
  };
  const view = () =>
    interact(query, {
      ...auth,
      now: () => new Date(now),
    } as unknown as WorkContext);

  // Bound delivery waiting on checks and review for the current run.
  const delivery = {
    runId,
    repo,
    number: 4480,
    head: 'bc6c3367ed1e79521e08d444b49f330f9c55e36b',
    baseRef: 'main',
    state: 'waiting',
    observedAt: now,
  };
  docs.set(taskPath, {
    revision: 1,
    task: {
      task,
      runCount: 1,
      consecutiveLost: 0,
      updatedAt: now,
      work,
      delivery,
    },
  });
  docs.set(run1Path, baseRun);
  expect((await view()).activity?.pullRequest).toEqual({
    repo,
    number: 4480,
    state: 'waiting',
  });

  // Closed-unmerged / withdrawn delivery clears owner.delivery while run.result.ref remains.
  docs.set(taskPath, {
    revision: 2,
    task: {
      task,
      runCount: 1,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  expect((await view()).activity?.pullRequest).toBeUndefined();

  // Direct merged-deliverable result without owner.delivery still surfaces as merged.
  docs.set(run1Path, {
    ...baseRun,
    result: {
      ok: true,
      summary: 'merged-deliverable',
      ref: 'https://github.com/jlapenna/agent-lcars/pull/4480',
    },
  });
  expect((await view()).activity?.pullRequest).toEqual({
    repo,
    number: 4480,
    state: 'merged',
  });

  // Automated correction round on the same delivery keeps the bound PR visible.
  docs.set(taskPath, {
    revision: 3,
    task: {
      task,
      activeRunId: run2,
      runCount: 2,
      consecutiveLost: 0,
      updatedAt: now,
      work,
      delivery: { ...delivery, correctionRunId: run2 },
    },
  });
  docs.set(run2Path, {
    ...baseRun,
    runId: run2,
    state: 'running',
    result: undefined,
  });
  expect((await view()).activity?.pullRequest).toEqual({
    repo,
    number: 4480,
    state: 'open',
  });

  // A subsequent human Continue round after merge does not inherit round 1's merged PR.
  docs.set(taskPath, {
    revision: 4,
    task: {
      task,
      runCount: 2,
      consecutiveLost: 0,
      updatedAt: now,
      work,
      delivery: {
        ...delivery,
        state: 'complete',
        mergeCommit: 'cd7aaf643d7933f9d77c259ab2ed990250f51d37',
      },
    },
  });
  docs.set(run2Path, {
    ...baseRun,
    runId: run2,
    result: { ok: true, summary: 'completed' },
  });
  expect((await view()).activity?.pullRequest).toBeUndefined();
});

it('persists public say updates across rounds for Console and read-only viewers without re-posting to Slack', async () => {
  vi.stubEnv('PROJECT_ID', 'test-project');
  vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', 'test-db');
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      app: 'A',
      team: 'T',
      routes: [
        {
          channel: 'C',
          repo,
          pipeline: 'codex',
          users: { U: 'user:jlapenna' },
        },
      ],
    }),
  );
  const thread = 'T/C/1.000020';
  const threadKey = createHash('sha256')
    .update('A/' + thread)
    .digest('hex');
  docs.set('slack-threads/' + threadKey, {
    id,
    actor: operator.principal,
    thread,
    app: 'A',
    repo,
  });
  const task = { workId: id };
  const taskPath = 'orchestrator-tasks/' + encodeURIComponent('work:' + id);
  const run1Path = 'orchestrator-runs/' + encodeURIComponent(runId);
  const run2 = 'work:' + id + '/r2';
  const run2Path = 'orchestrator-runs/' + encodeURIComponent(run2);
  const work = {
    origin: {
      principal: 'svc:lcars-slack-jlapenna',
      channel: 'slack',
      thread,
    },
    spec: {
      target: { repo },
      title: 'Report task',
      description: 'Audit queue',
      pipeline: 'codex',
      deliverable: 'report' as const,
    },
  };
  const live1 = {
    task,
    runId,
    requestId: id,
    requestSource: 'caller',
    events: [],
    state: 'running',
    pipeline: 'codex',
    createdAt: now,
    updatedAt: now,
    leaseExpiresAt: '2026-12-01T01:00:00Z',
    queue: { state: 'claimed', tokenHash: hashRunToken('r1-token') },
  };
  docs.set(taskPath, {
    revision: 1,
    task: {
      task,
      activeRunId: runId,
      runCount: 1,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  docs.set(run1Path, live1);

  const surface = {
    version: '1.0' as const,
    createSurface: {
      surfaceId: 'result',
      catalogId: 'lcars.jlapenna.net:present/v1' as const,
      components: [
        { id: 'root', component: 'Column' as const, children: ['checks'] },
        {
          id: 'checks',
          component: 'Checklist' as const,
          items: [{ text: 'Round 1 verified', done: true }],
        },
      ],
    },
  };
  expect(
    (
      await send(
        {
          op: 'say',
          runId,
          requestId: 'result',
          text: 'Round 1 [summary](https://example.org/r1)',
          surface,
        },
        { bearerToken: 'r1-token' },
      )
    ).status,
  ).toBe(200);

  // work.reader remains ownership-only (#2502); pipeline-restricted operators and Console admins can read, not answer.
  const workReader = {
    principal: 'user:viewer',
    subject: 'github:viewer',
    via: 'session',
    pipelines: [],
    scopes: new Set(['work.reader']),
  };
  const claudeOnlyOperator = {
    principal: 'user:claude-op',
    subject: 'github:claude-op',
    via: 'session',
    pipelines: ['claude'],
    scopes: new Set(['work.operator']),
  };
  const wrongRepoOperator = {
    ...claudeOnlyOperator,
    sourceRepository: 'jlapenna/other-repo',
  };
  expect(
    (await send({ op: 'read', id }, { principal: workReader })).status,
  ).toBe(403);
  expect(
    (await send({ op: 'read', id }, { principal: claudeOnlyOperator })).status,
  ).toBe(200);
  expect((await send({ op: 'read', id }, { canReadAll: true })).status).toBe(
    200,
  );
  expect(
    (await send({ op: 'read', id }, { principal: wrongRepoOperator })).status,
  ).toBe(403);
  expect(
    (
      await send(
        {
          op: 'answer',
          id,
          runId,
          questionId: 'q1',
          requestId: 'a1',
          values: {},
        },
        { principal: claudeOnlyOperator },
      )
    ).status,
  ).toBe(403);

  // Advance to Round 2: Console keeps Round 1's update + A2UI presentation,
  // while Slack omits update/presentation so Round 1's card is not re-posted.
  docs.set(taskPath, {
    revision: 2,
    task: {
      task,
      activeRunId: run2,
      runCount: 2,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  docs.set(run2Path, {
    ...live1,
    runId: run2,
    queue: { state: 'claimed', tokenHash: hashRunToken('r2-token') },
  });

  const consoleRead = await send(
    { op: 'read', id },
    { principal: claudeOnlyOperator },
  );
  expect(consoleRead.status).toBe(200);
  expect(consoleRead.data).toMatchObject({
    id,
    runId: run2,
    update: 'Round 1 [summary](https://example.org/r1)',
    presentation: {
      components: [
        { id: 'root', component: 'Column', children: ['checks'] },
        {
          id: 'checks',
          component: 'Checklist',
          items: [{ text: 'Round 1 verified', done: true }],
        },
      ],
    },
  });

  const slackAuth = {
    principal: {
      principal: 'svc:lcars-slack-jlapenna',
      subject: 'svc:lcars-slack-jlapenna',
      via: 'slack',
      channel: 'slack',
      pipelines: ['codex'],
      scopes: new Set(['slack.interact']),
    },
  };
  const slackQuery = {
    op: 'slack-view' as const,
    app: 'A',
    team: 'T',
    channel: 'C',
    root: '1.000020',
    repo,
  };
  const slackViewR2Running = await interact(slackQuery, {
    ...slackAuth,
    now: () => new Date(now),
  } as unknown as WorkContext);
  expect(slackViewR2Running.update).toBeUndefined();
  expect(slackViewR2Running.presentation).toBeUndefined();
  expect(slackViewR2Running.activity?.latest).toBe(
    'Round 1 [summary](https://example.org/r1)',
  );

  // Round 2 finishes as a deliverable: report without calling say: Slack projects activity.report.
  docs.set(taskPath, {
    revision: 3,
    task: {
      task,
      runCount: 2,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  docs.set(run2Path, {
    ...live1,
    runId: run2,
    state: 'finished',
    result: {
      ok: true,
      summary: 'report',
      message:
        '# Queue audit\n\nAll [checks](https://example.org/checks) green.',
      recoveredAfterProviderExit: 137,
    },
  });
  const slackViewReport = await interact(slackQuery, {
    ...slackAuth,
    now: () => new Date(now),
  } as unknown as WorkContext);
  expect(slackViewReport.activity?.report).toEqual({
    text: '# Queue audit\n\nAll [checks](https://example.org/checks) green.',
    recovered: true,
  });

  // Round 3 reuses requestId 'result' cleanly to replace Round 1's update.
  const run3 = 'work:' + id + '/r3';
  docs.set(taskPath, {
    revision: 4,
    task: {
      task,
      activeRunId: run3,
      runCount: 3,
      consecutiveLost: 0,
      updatedAt: now,
      work,
    },
  });
  docs.set('orchestrator-runs/' + encodeURIComponent(run3), {
    ...live1,
    runId: run3,
    queue: { state: 'claimed', tokenHash: hashRunToken('r3-token') },
  });
  expect(
    (
      await send(
        {
          op: 'say',
          runId: run3,
          requestId: 'result',
          text: 'Round 3 replacement',
        },
        { bearerToken: 'r3-token' },
      )
    ).data,
  ).toMatchObject({
    runId: run3,
    update: 'Round 3 replacement',
  });
  expect(
    (await send({ op: 'read', id }, { principal: claudeOnlyOperator })).data
      .presentation,
  ).toBeUndefined();
});
