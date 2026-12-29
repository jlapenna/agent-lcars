import { MemoryStore, Orchestrator } from '@agent-lcars/orchestrator';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InboxCard } from '../app/inbox-card';
import { inboxCardKey, inboxCardSignature } from '../app/inbox-card';

const mocks = vi.hoisted(() => ({
  loadInbox: vi.fn(),
  clearNeedsHumanLabel: vi.fn(),
  getTaskDetail: vi.fn(),
  getSessionArchive: vi.fn(),
  readEffectiveReviewPolicy: vi.fn(),
  readAgentDispatchSetting: vi.fn(),
  deleteSessionFiles: vi.fn(),
}));

vi.mock('./inbox-view', () => ({ loadInbox: mocks.loadInbox }));
vi.mock('./backend-actions', () => ({
  clearNeedsHumanLabel: mocks.clearNeedsHumanLabel,
}));
vi.mock('./review-policy', () => ({
  readEffectiveReviewPolicy: mocks.readEffectiveReviewPolicy,
}));
vi.mock('./agent-dispatch', () => ({
  readAgentDispatchSetting: mocks.readAgentDispatchSetting,
}));
vi.mock('./cli-sessions', async (original) => ({
  ...(await original<typeof import('./cli-sessions')>()),
  getCliSessions: async () => ({ sessions: [], warnings: [] }),
}));
vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: () => ({ store }),
}));
vi.mock('./task-detail', () => ({ getTaskDetail: mocks.getTaskDetail }));
vi.mock('./session-archive', async (original) => ({
  ...(await original<typeof import('./session-archive')>()),
  getSessionArchive: mocks.getSessionArchive,
}));
vi.mock('./session-files', async (original) => ({
  ...(await original<typeof import('./session-files')>()),
  deleteSessionFiles: mocks.deleteSessionFiles,
}));

import { type ConsoleContext, createConsoleHandler } from './console-router';
import type { DecisionSnoozes } from './decision-snooze-contract';
import { getWatchedRepos } from './github-client';
import type { WorkPrincipal } from './work-auth';
import type { WorkContext } from './work-mint';

const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const NOW = '2026-12-25T12:00:00.000Z';
const [repo] = getWatchedRepos();
const REPO = `${repo!.owner}/${repo!.name}`;

const principal: WorkPrincipal = {
  principal: 'svc:work-reader',
  subject: 'work-reader@example.com',
  scopes: new Set(['work.operator', 'console.admin']),
  pipelines: ['claude', 'codex'],
  via: 'google',
};

let snoozes: DecisionSnoozes;
let store: MemoryStore;
let orchestrator: Orchestrator;

function context(
  overrides: Partial<ConsoleContext> = {},
  caller: WorkPrincipal | undefined = principal,
): ConsoleContext {
  return {
    viewer: { userId: async () => '42' },
    work: {
      principal: caller,
      runtime: { store, orchestrator, drain: async () => undefined },
      sessionDocsForRuns: async () => [],
      awaitingForm: async () => false,
      now: () => new Date(NOW),
    } as unknown as WorkContext,
    snoozes: () => ({
      read: async () => ({ ...snoozes }),
      change: async (_user, anchors, minutes) => {
        for (const { anchor, signature } of anchors)
          if (minutes === undefined) delete snoozes[anchor];
          else
            snoozes[anchor] = {
              signature,
              snoozedAt: NOW,
              expiresAt: '2026-12-25T13:00:00.000Z',
            };
        return snoozes;
      },
    }),
    ...overrides,
  };
}

async function call(
  path: string,
  body?: unknown,
  ctx: ConsoleContext = context(),
) {
  const { response } = await createConsoleHandler().handle(
    new Request(`https://lcars.test/api/work/v1${path}`, {
      ...(body !== undefined && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    }),
    { prefix: '/api/work/v1', context: ctx },
  );
  return { status: response?.status, body: await response?.json() };
}

const githubCard = {
  item: {
    kind: 'issue',
    repo,
    number: 7,
    title: 'Pick a region',
    url: `https://github.com/${REPO}/issues/7`,
    updatedAt: '2026-12-25T10:00:00.000Z',
    actionTypes: ['needs-human'],
    labels: ['agent:claude', 'status:needs-human'],
    assigneeLogins: [],
    body: 'The whole description',
    lastCommentBody: 'Which region?',
    decisionRunId: `${REPO}#7/r1`,
    humanDecision: {
      ask: 'Which region?',
      choices: [
        { kind: 'option', label: 'East' },
        { kind: 'option', label: 'West' },
      ],
      runId: `${REPO}#7/r1`,
    },
  },
} as unknown as InboxCard;

const sessionCard = {
  session: {
    sessionId: 'abc',
    agent: 'claude-code',
    title: 'Local work',
    liveness: 'idle',
  },
  host: 'pike',
  since: '2026-12-25T11:00:00.000Z',
} as unknown as InboxCard;

function inbox(
  cards: InboxCard[],
  warnings: string[] = [],
  overrides: object = {},
) {
  mocks.loadInbox.mockResolvedValue({
    allCards: cards,
    queuedCards: cards,
    sessionsByRunId: new Map(),
    warnings,
    snapshotStartedAt: NOW,
    itemsFetchedAt: '2026-12-25T11:59:59.000Z',
    activityFetchedAt: NOW,
    queuedKeys: new Set(cards.map(inboxCardKey)),
    parkedRunIds: new Set([`${REPO}#7/r1`]),
    partial: { github: false, session: false },
    activity: { warnings: [], liveRuns: [], recentRuns: [] },
    queueView: { waitingOnDeploy: [], blocked: [], rest: [] },
    ...overrides,
  });
}

/** A native item whose first run ended as `summary` with `message`. */
async function settled(summary: 'park' | 'report', message: string) {
  await orchestrator.request({
    taskId: { workId: WORK_ID },
    requestId: 'first',
    pipeline: 'claude',
    params: { mode: 'implement' },
    work: {
      origin: { channel: 'api', principal: 'svc:work-reader' },
      spec: {
        title: 'Pick a region',
        description: 'Choose',
        pipeline: 'claude',
        target: { repo: REPO },
      },
    },
  });
  const [run] = await store.listRuns({ workId: WORK_ID });
  await orchestrator.report(run!.runId, { ok: true, summary, message });
  return run!.runId;
}

beforeEach(() => {
  vi.clearAllMocks();
  snoozes = {};
  store = new MemoryStore();
  orchestrator = new Orchestrator(store, { now: () => NOW });
  inbox([githubCard, sessionCard]);
});

describe('access', () => {
  it.each(['/inbox', '/views', '/views/bridge', '/views/sessions/abc'])(
    'refuses %s to a caller that may not see the Console',
    async (path) => {
      const known = { ...context(), viewer: undefined };
      const anonymous = {
        ...known,
        work: { ...known.work, principal: undefined },
      };
      expect((await call(path, undefined, known)).status).toBe(403);
      expect((await call(path, undefined, anonymous)).status).toBe(401);
      expect(mocks.loadInbox).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['/inbox/snooze', { minutes: 60 }],
    ['/inbox/unsnooze', {}],
    ['/inbox/resolve', {}],
  ])('refuses %s without a Work grant', async (path, extra) => {
    const ctx = context();
    ctx.work = { ...ctx.work, principal: undefined };
    const { status } = await call(
      path,
      { item: 'session:abc', signature: 's', ...extra },
      ctx,
    );
    expect(status).toBe(403);
    expect(snoozes).toEqual({});
  });
});

describe('DELETE /views/sessions/{id}/transcript', () => {
  const remove = async (ctx: ConsoleContext) => {
    const { response } = await createConsoleHandler().handle(
      new Request(
        'https://lcars.test/api/work/v1/views/sessions/s1/transcript',
        { method: 'DELETE' },
      ),
      { prefix: '/api/work/v1', context: ctx },
    );
    return { status: response?.status, body: await response?.json() };
  };

  it('needs a Work grant and Console access', async () => {
    const ungranted = context();
    ungranted.work = { ...ungranted.work, principal: undefined };
    expect((await remove(ungranted)).status).toBe(403);
    expect((await remove({ ...context(), viewer: undefined })).status).toBe(
      403,
    );
    expect(mocks.deleteSessionFiles).not.toHaveBeenCalled();
  });

  it('answers what was deleted, or why nothing was', async () => {
    mocks.deleteSessionFiles.mockResolvedValueOnce(3);
    expect(await remove(context())).toEqual({
      status: 200,
      body: { files: 3 },
    });
    mocks.deleteSessionFiles.mockResolvedValueOnce(undefined);
    expect((await remove(context())).status).toBe(409);
    mocks.deleteSessionFiles.mockRejectedValueOnce(new Error('down'));
    expect((await remove(context())).status).toBe(503);
  });
});

describe('GET /inbox', () => {
  it('lists each item with what the caller can do to it', async () => {
    const { status, body } = await call('/inbox');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      observedAt: '2026-12-25T11:59:59.000Z',
      complete: true,
      items: [
        {
          item: `${REPO}#7`,
          source: 'github',
          runId: `${REPO}#7/r1`,
          question: { ask: 'Which region?', choices: ['East', 'West'] },
          actions: ['answer', 'snooze', 'resolve'],
        },
        { item: 'session:abc', source: 'session', actions: ['snooze'] },
      ],
    });
  });

  it('hides a snoozed item until it is asked for', async () => {
    snoozes['session:abc'] = {
      signature: inboxCardSignature(sessionCard),
      snoozedAt: NOW,
      expiresAt: '2026-12-25T13:00:00.000Z',
    };
    const listed = async (query: string) =>
      (await call(`/inbox${query}`)).body.items.map(
        (item: { item: string }) => item.item,
      );
    expect(await listed('')).toEqual([`${REPO}#7`]);
    expect(await listed('?snoozed=only')).toEqual(['session:abc']);
    expect(await listed('?snoozed=include')).toHaveLength(2);
  });

  it('says the list is incomplete when a source or the snoozes fail', async () => {
    inbox([], ['Activity unavailable']);
    expect((await call('/inbox')).body).toMatchObject({
      complete: false,
      items: [],
    });
    inbox([sessionCard]);
    const { body } = await call(
      '/inbox',
      undefined,
      context({
        viewer: {
          userId: async () => {
            throw new Error('GitHub down');
          },
        },
      }),
    );
    expect(body.complete).toBe(false);
    expect(body.items).toHaveLength(1);
  });

  it('refuses a filter the page would ignore', async () => {
    expect((await call('/inbox?repo=nobody/nothing')).status).toBe(400);
    expect((await call('/inbox?reason=typo')).status).toBe(400);
    expect((await call('/inbox?repository=x')).status).toBe(400);
  });
});

describe('GET /inbox/item', () => {
  it('returns the whole question', async () => {
    const { body } = await call(
      `/inbox/item?item=${encodeURIComponent(`${REPO}#7`)}`,
    );
    expect(body).toMatchObject({
      queued: true,
      text: 'Which region?',
      body: 'The whole description',
    });
    expect((await call('/inbox/item?item=session:gone')).status).toBe(404);
  });
});

/** A native card whose latest run ended as `summary`. */
const nativeCard = (summary: 'park' | 'report', result: object = {}) =>
  ({
    kind: summary === 'park' ? 'decision' : 'report',
    queued: summary === 'park',
    canReply: true,
    work: {
      id: `work:${WORK_ID}`,
      anchor: { workId: WORK_ID },
      state: summary === 'park' ? 'parked' : 'done',
      spec: { title: 'Native', pipeline: 'claude', target: { repo: REPO } },
      createdAt: NOW,
      updatedAt: NOW,
      runs: [
        {
          runId: `work:${WORK_ID}/r1`,
          state: 'finished',
          pipeline: 'claude',
          updatedAt: NOW,
          result: { ok: true, summary, message: 'Details', ...result },
        },
      ],
    },
  }) as unknown as InboxCard;

describe('actions', () => {
  const path = `/inbox/item?item=work:${WORK_ID}`;

  it('offers no plain answer anywhere while a form is open', async () => {
    inbox([nativeCard('park')]);
    const ctx = context();
    ctx.work = { ...ctx.work, awaitingForm: async () => true };
    const listed = (await call('/inbox', undefined, ctx)).body.items;
    const bridge = (await call('/views/bridge', undefined, ctx)).body.data;
    const detail = (await call(path, undefined, ctx)).body;
    expect(listed[0].actions).toEqual(['snooze']);
    expect(bridge.decisions[0].actions).toEqual(['snooze']);
    expect(detail).toMatchObject({ actions: ['snooze'], awaitingForm: true });
  });

  it('names an issue whose question is open the same way', async () => {
    inbox([githubCard]);
    const ctx = context();
    const awaitingForm = vi.fn(async () => true);
    ctx.work = { ...ctx.work, awaitingForm };
    const detail = await call(
      `/inbox/item?item=${encodeURIComponent(`${REPO}#7`)}`,
      undefined,
      ctx,
    );
    expect(detail.body).toMatchObject({ awaitingForm: true });
    expect(detail.body.actions).not.toContain('answer');
    expect(awaitingForm).toHaveBeenCalledWith(`${REPO}#7`, `${REPO}#7/r1`);
  });

  it('offers only a follow-up on a report that left the Inbox', async () => {
    inbox([nativeCard('report')], [], {
      queuedCards: [],
      queuedKeys: new Set(),
    });
    const { body } = await call(path);
    expect(body).toMatchObject({ queued: false, actions: ['answer'] });
    expect(body.warnings).toEqual([]);
  });

  it('warns when only the start of a report could be read', async () => {
    inbox([nativeCard('report', { messageOverflow: { chunks: 2 } })]);
    expect((await call(path)).body.warnings).toEqual([
      expect.stringContaining('only its start'),
    ]);
  });
});

describe('an unreadable source', () => {
  it('is never reported as an item that is gone', async () => {
    inbox([], ['down'], { partial: { github: false, session: true } });
    const change = { signature: 's', minutes: 60 };
    expect((await call('/inbox/item?item=session:abc')).status).toBe(503);
    expect(
      (await call('/inbox/snooze', { item: 'session:abc', ...change })).status,
    ).toBe(503);
    expect((await call(`/inbox/item?item=work:${WORK_ID}`)).status).toBe(404);
    mocks.loadInbox.mockRejectedValue(new Error('Firestore down'));
    expect(
      (await call('/inbox/snooze', { item: 'session:abc', ...change })).status,
    ).toBe(503);
  });

  it('offers no answer to a run that failed rather than asked', async () => {
    inbox([githubCard], [], { parkedRunIds: new Set() });
    const [item] = (await call('/inbox')).body.items;
    expect(item.runId).toBeUndefined();
    expect(item.actions).toEqual(['snooze', 'resolve']);
  });
});

describe('POST /inbox/snooze', () => {
  const signature = inboxCardSignature(sessionCard);

  it('snoozes the observation the caller read, and undoes it', async () => {
    const item = 'session:abc';
    expect(
      await call('/inbox/snooze', { item, signature, minutes: 60 }),
    ).toEqual({
      status: 200,
      body: { item, snoozedUntil: '2026-12-25T13:00:00.000Z' },
    });
    expect((await call('/inbox/unsnooze', { item, signature })).body).toEqual({
      item,
      removed: true,
    });
    expect(snoozes).toEqual({});
  });

  it('refuses an item that changed or left', async () => {
    const stale = { signature: 'old', minutes: 60 };
    expect(
      (await call('/inbox/snooze', { item: 'session:abc', ...stale })).status,
    ).toBe(409);
    expect(
      (await call('/inbox/snooze', { item: 'session:gone', ...stale })).status,
    ).toBe(404);
    expect(snoozes).toEqual({});
  });
});

describe('POST /inbox/answer', () => {
  const item = `work:${WORK_ID}`;
  const question =
    'Human ask: Which region?\nHuman option: East\nHuman option: West';

  it('admits an offered choice once, however often it is sent', async () => {
    const runId = await settled('park', question);
    const first = await call('/inbox/answer', { item, runId, choice: 'East' });
    expect(first.status).toBe(200);
    const runs = await store.listRuns({ workId: WORK_ID });
    expect(runs).toHaveLength(2);
    expect(runs.at(-1)?.params).toMatchObject({
      reply: 'Selected: East\n\nFor this request: Which region?',
      replyChannel: 'api',
      replyPrincipal: 'svc:work-reader',
    });
    expect(
      (await call('/inbox/answer', { item, runId, choice: 'East' })).body,
    ).toEqual(first.body);
    expect(
      (await call('/inbox/answer', { item, runId, choice: 'West' })).status,
    ).toBe(409);
    expect(await store.listRuns({ workId: WORK_ID })).toHaveLength(2);
  });

  it('starts a new session for a choice when asked to', async () => {
    const runId = await settled('park', question);
    await call('/inbox/answer', { item, runId, choice: 'East', fresh: true });
    const runs = await store.listRuns({ workId: WORK_ID });
    expect(runs.at(-1)?.params?.['replyResumeRequested']).toBe('false');
  });

  it("returns a GitHub answer's receipt after its label cleared", async () => {
    const task = { repo: REPO, issue: 7 };
    await orchestrator.request({
      taskId: task,
      requestId: 'first',
      pipeline: 'claude',
      params: { mode: 'implement' },
      work: {
        origin: { channel: 'api', principal: 'svc:work-reader' },
        spec: {
          title: 'Pick a region',
          description: 'Choose',
          pipeline: 'claude',
          target: { repo: REPO },
        },
      },
    });
    const [run] = await store.listRuns(task);
    await orchestrator.report(run!.runId, { ok: true, summary: 'park' });
    const label = async (labels: string[], updatedAt: string) => {
      const generation = await store.beginGithubAnchorProjectionRefresh(task);
      await store.applyGithubAnchorProjectionRefresh({
        anchor: task,
        generation,
        projection: {
          anchor: task,
          kind: 'issue',
          state: 'open',
          title: 'Pick a region',
          url: `https://github.com/${REPO}/issues/7`,
          body: '',
          labels,
          assigneeLogins: [],
          sourceUpdatedAt: updatedAt,
          observedAt: updatedAt,
        },
      });
    };
    await label(['status:needs-human'], NOW);
    const request = { item: `${REPO}#7`, runId: run!.runId, text: 'East' };
    const first = await call('/inbox/answer', request);
    expect(first.status).toBe(200);
    await orchestrator.report(first.body.admittedRunId, {
      ok: true,
      summary: 'done',
    });
    await label([], '2026-12-25T12:05:00.000Z');
    expect(await call('/inbox/answer', request)).toEqual(first);
    expect(
      (await call('/inbox/answer', { ...request, text: 'West' })).status,
    ).toBe(409);
    expect(await store.listRuns(task)).toHaveLength(2);
  });

  it('follows up on a report', async () => {
    const runId = await settled('report', 'All green');
    const { status } = await call('/inbox/answer', {
      item,
      runId,
      text: 'Check staging too',
    });
    expect(status).toBe(200);
    expect(
      (await call('/inbox/answer', { item, runId, text: 'Other' })).status,
    ).toBe(409);
  });

  it('refuses a choice nobody offered, a session and an ambiguous body', async () => {
    const runId = await settled('park', question);
    const status = async (body: object) =>
      (await call('/inbox/answer', { item, runId, ...body })).status;
    expect(await status({ choice: 'North' })).toBe(400);
    expect(await status({ item: 'session:abc', text: 'hi' })).toBe(400);
    expect(await status({ text: 'a', choice: 'East' })).toBe(400);
    expect(await status({})).toBe(400);
    expect(await store.listRuns({ workId: WORK_ID })).toHaveLength(1);
  });

  it("stays within the caller's pipelines", async () => {
    const runId = await settled('park', question);
    const { status } = await call(
      '/inbox/answer',
      { item, runId, text: 'Go' },
      context({}, { ...principal, pipelines: ['codex'] }),
    );
    expect(status).toBe(403);
  });
});

describe('POST /inbox/resolve', () => {
  const input = {
    item: `${REPO}#7`,
    signature: inboxCardSignature(githubCard),
  };
  const labels = (values: string[]) =>
    vi
      .spyOn(store, 'readGithubAnchorProjection')
      .mockResolvedValue({ labels: values } as never);

  it('clears the label and reports a write that did not land', async () => {
    labels([]);
    expect((await call('/inbox/resolve', input)).status).toBe(200);
    expect(mocks.clearNeedsHumanLabel).toHaveBeenCalledWith(repo, 7);
    labels(['status:needs-human']);
    expect((await call('/inbox/resolve', input)).status).toBe(503);
  });

  it('refuses a local session', async () => {
    expect(
      (
        await call('/inbox/resolve', {
          item: 'session:abc',
          signature: inboxCardSignature(sessionCard),
        })
      ).status,
    ).toBe(400);
  });
});

describe('views', () => {
  it("counts the Bridge's decisions from every Inbox source", async () => {
    inbox([githubCard, sessionCard], ['Sessions partly read']);
    const { status, body } = await call('/views/bridge');
    expect(status).toBe(200);
    expect(
      body.data.decisions.map((item: { item: string }) => item.item),
    ).toEqual([`${REPO}#7`, 'session:abc']);
    expect(body.warnings).toContain('Sessions partly read');
  });

  it('refuses an unwatched repository on Shuttlebay', async () => {
    expect((await call('/views/shuttlebay?repo=nobody/nothing')).status).toBe(
      400,
    );
  });

  it('says an unread review policy is unread, not off', async () => {
    mocks.readEffectiveReviewPolicy.mockResolvedValue({ available: false });
    const { body } = await call('/views/settings');
    expect(body.data.reviewPolicy).toBeUndefined();
    expect(body.warnings).toContain('Review policy could not be read.');
  });

  it('answers the coding agents Settings shows, or says they are unread', async () => {
    mocks.readEffectiveReviewPolicy.mockResolvedValue({ available: false });
    mocks.readAgentDispatchSetting.mockResolvedValueOnce({ off: ['pi'] });
    const read = await call('/views/settings');
    expect(read.body.data.codingAgents).toEqual({ off: ['pi'] });
    expect(read.body.warnings).not.toContain(
      'Coding agents could not be read.',
    );
    const unread = await call('/views/settings');
    expect(unread.body.data).not.toHaveProperty('codingAgents');
    expect(unread.body.warnings).toContain('Coding agents could not be read.');
  });

  it('never serves stored run records', async () => {
    mocks.getTaskDetail.mockResolvedValue({
      status: 'ok',
      generatedAt: NOW,
      runs: [{ queue: { tokenHash: 'secret-hash' } }],
      item: { title: 'Task' },
    });
    const { status, body } = await call(`/views/tasks/${REPO}/7`);
    expect(status).toBe(200);
    expect(body).toEqual({
      view: 'task',
      observedAt: NOW,
      warnings: [],
      data: { item: { title: 'Task' } },
    });
  });

  it('bounds the session list and says how many matched', async () => {
    mocks.getSessionArchive.mockResolvedValue({
      rows: Array.from({ length: 150 }, (_, i) => ({
        sessionId: String(i),
        lastActivityAt: NOW,
      })),
      warnings: [],
    });
    const { body } = await call('/views/sessions');
    expect(body.data.total).toBe(150);
    expect(body.data.sessions).toHaveLength(100);
  });

  it('pages through every session once, also when their times are equal', async () => {
    const rows = ['a', 'c', 'b', 'd', 'e'].map((sessionId) => ({
      sessionId,
      lastActivityAt: sessionId === 'e' ? '2026-12-24T00:00:00.000Z' : NOW,
    }));
    mocks.getSessionArchive.mockResolvedValue({ rows, warnings: [] });
    const seen: string[][] = [];
    let cursor = '';
    do {
      const { body } = await call(`/views/sessions?limit=2${cursor}`);
      expect(body.data.total).toBe(5);
      seen.push(
        body.data.sessions.map((row: { sessionId: string }) => row.sessionId),
      );
      cursor = body.data.next ? `&cursor=${body.data.next}` : '';
    } while (cursor);
    expect(seen).toEqual([['d', 'c'], ['b', 'a'], ['e']]);
    expect((await call('/views/sessions?cursor=nonsense')).status).toBe(400);
  });

  it('filters sessions by host and by a repository nobody watches', async () => {
    mocks.getSessionArchive.mockResolvedValue({ rows: [], warnings: [] });
    const path = '/views/sessions?repo=some/where&host=pike';
    expect((await call(path)).status).toBe(200);
    expect(mocks.getSessionArchive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repo: { owner: 'some', name: 'where' },
        host: 'pike',
      }),
    );
  });

  it('refuses unknown filters and reports an unreadable archive', async () => {
    expect((await call('/views/costs?repo=nobody/nothing')).status).toBe(400);
    expect((await call('/views/costs?agent=hal')).status).toBe(400);
    mocks.getSessionArchive.mockResolvedValue({
      rows: [],
      warnings: ['down'],
      available: false,
    });
    expect((await call('/views/costs')).status).toBe(503);
  });
});
