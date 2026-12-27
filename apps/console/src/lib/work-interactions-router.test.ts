// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

import { hashRunToken } from './run-token';
import {
  interactionsHandler,
  reconcileInteractions,
  resumeEarlyAnswer,
} from './work-interactions-router';
import type { WorkContext } from './work-mint';
import { requestReply } from './work-reply';

vi.mock('./work-reply', () => ({ requestReply: vi.fn() }));
const docs = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('./work-slack', async (original) => {
  const actual = await original<typeof import('./work-slack')>();
  function snapshot(path: string) {
    return {
      id: path.slice(path.lastIndexOf('/') + 1),
      get: (key: string) => docs.get(path)?.[key],
      ref: {
        update: async (change: object) =>
          docs.set(path, { ...docs.get(path), ...change }),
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
            docs: [...docs]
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
      exists: docs.has(path),
      data: () => docs.get(path),
      get: (field: string) => docs.get(path)?.[field],
    }),
    set: ({ path }: Ref, data: Record<string, unknown>) => docs.set(path, data),
    create: ({ path }: Ref, data: Record<string, unknown>) => {
      expect(docs.has(path)).toBe(false);
      docs.set(path, data);
    },
  };
  return {
    ...actual,
    interactionDb: () => ({
      collection,
      runTransaction: (fn: (transaction: typeof tx) => unknown) => fn(tx),
    }),
  };
});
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
    blocks: [
      {
        kind: 'deliverable',
        url: 'https://example.org/report',
        title: 'Report',
        description: 'Summary',
      },
    ],
  };
  expect((await send(say, agent)).data).toMatchObject({ blocks: say.blocks });
  expect(
    (await send({ ...say, requestId: 'step2', text: 'Latest' }, agent)).status,
  ).toBe(200);
  expect((await send({ ...say, blocks: [] }, agent)).status).toBe(400);
  expect((await send({ ...say, blocks: undefined }, agent)).status).toBe(409);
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
