import { WORK_PARAM_TEXT_MAX_BYTES } from '@agent-lcars/dispatch-contracts';
import {
  decidedRun,
  isRefusal,
  MemoryScheduleStore,
  MemoryStore,
  Orchestrator,
  type TaskId,
} from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import { deriveItemState } from '@agent-lcars/work/derive';
import { describe, expect, it, vi } from 'vitest';

import { admitWaitingReply } from './reply-resume';
import type { WorkContext } from './work-mint';
import { type ReplyRequest, requestReply } from './work-reply';
import {
  resumeUriFor,
  selectResumeSession,
  sessionSelection,
} from './work-resume-session';

/** A minimal, valid `IssueAgentSessionDoc` -- every field the type
 *  requires, none of the ones it doesn't. Mirrors `work-router.test.ts`'s
 *  own `sessionDoc` fixture helper. */
function session(over: Partial<SessionDoc> = {}): SessionDoc {
  return {
    source: 'issue-agent',
    sessionId: 's1',
    agent: 'claude-code',
    liveness: 'ended',
    startedAt: '2026-09-04T00:00:00.000Z',
    lastActivityAt: '2026-09-04T00:00:00.000Z',
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    repo: { owner: 'octo', name: 'example' },
    intentId: 'work:01ABC/r1',
    transcriptGcsUri: 'gs://b/runs/work:01ABC%2Fr1/claude-code/s1.jsonl',
    renderable: true,
    ...over,
  } as SessionDoc;
}

describe('selectResumeSession', () => {
  const runIds = new Set(['work:01ABC/r1', 'work:01ABC/r2']);

  it('picks the newest session belonging to one of the item runs', () => {
    const older = session({
      sessionId: 'old',
      lastActivityAt: '2026-09-01T00:00:00.000Z',
    });
    const newer = session({
      sessionId: 'new',
      lastActivityAt: '2026-09-03T00:00:00.000Z',
    });
    expect(
      selectResumeSession([older, newer], runIds, 'claude')?.sessionId,
    ).toBe('new');
  });

  it('ignores a session from another item', () => {
    expect(
      selectResumeSession(
        [session({ intentId: 'work:01OTHER/r1' })],
        runIds,
        'claude',
      ),
    ).toBeUndefined();
  });

  it('ignores a session with no archived transcript', () => {
    expect(
      selectResumeSession(
        [session({ transcriptGcsUri: undefined, renderable: undefined })],
        runIds,
        'claude',
      ),
    ).toBeUndefined();
  });

  it('ignores a session whose agent does not match the pipeline', () => {
    expect(
      selectResumeSession([session({ agent: 'codex' })], runIds, 'claude'),
    ).toBeUndefined();
    expect(selectResumeSession([session({})], runIds, 'codex')).toBeUndefined();
  });

  it('selects a codex session for a codex reply', () => {
    const doc = session({ agent: 'codex' });
    expect(selectResumeSession([doc], runIds, 'codex')?.sessionId).toBe(
      doc.sessionId,
    );
  });

  it('selects the root even when its Codex child has a newer archive', () => {
    const root = session({
      agent: 'codex',
      sessionId: 'root',
      lastActivityAt: '2026-09-01T00:00:00Z',
    });
    const child = session({
      agent: 'codex',
      sessionId: 'child',
      parentSessionId: 'root',
      lastActivityAt: '2026-09-02T00:00:00Z',
    });
    expect(selectResumeSession([root, child], runIds, 'codex')).toBe(root);
    expect(selectResumeSession([child], runIds, 'codex')).toBeUndefined();
    expect(sessionSelection([child], runIds, 'codex')).toEqual({
      freshReason: 'no-session',
    });
  });

  it('selects an antigravity session for an agy reply by its resume archive', () => {
    const doc = session({
      agent: 'antigravity',
      transcriptGcsUri: 'gs://b/runs/work:01ABC%2Fr1/antigravity/s1.jsonl',
      resumeGcsUri: 'gs://b/runs/work:01ABC%2Fr1/antigravity/s1.export.json',
    });
    expect(selectResumeSession([doc], runIds, 'agy')?.sessionId).toBe(
      doc.sessionId,
    );
  });

  it('still refuses to cross pipelines', () => {
    expect(
      selectResumeSession([session({ agent: 'codex' })], runIds, 'claude'),
    ).toBeUndefined();
    expect(
      selectResumeSession([session({ agent: 'claude-code' })], runIds, 'codex'),
    ).toBeUndefined();
  });

  it('does not select an opencode session that has only a sanitized transcript', () => {
    // The whole point of resumeGcsUri: a sanitized-only archive is NOT
    // resumable, and selecting it would resume into redaction markers.
    const doc = session({ agent: 'opencode', resumeGcsUri: undefined });
    expect(selectResumeSession([doc], runIds, 'opencode')).toBeUndefined();
    expect(sessionSelection([doc], runIds, 'opencode')).toEqual({
      freshReason: 'missing-archive',
    });
  });

  it('selects an opencode session that has a raw export', () => {
    const doc = session({
      agent: 'opencode',
      resumeGcsUri: 'gs://b/runs/r1/opencode/s1.export.json',
    });
    expect(selectResumeSession([doc], runIds, 'opencode')?.sessionId).toBe(
      doc.sessionId,
    );
  });

  it('skips claude subagent transcripts and picks the parent session', () => {
    const parent = session({
      sessionId: 'parent-uuid',
      lastActivityAt: '2026-09-01T00:00:00.000Z',
    });
    const subagent = session({
      sessionId: 'parent-uuid--subagent--a889900',
      lastActivityAt: '2026-09-03T00:00:00.000Z',
      transcriptGcsUri:
        'gs://b/runs/work:01ABC%2Fr1/claude-code/subagents/parent-uuid--subagent--a889900.jsonl',
    });
    expect(
      selectResumeSession([parent, subagent], runIds, 'claude')?.sessionId,
    ).toBe('parent-uuid');
    expect(selectResumeSession([subagent], runIds, 'claude')).toBeUndefined();
  });
});

describe('resumeUriFor', () => {
  it('refuses an archived transcript that is deleted or about to expire', () => {
    const archive = {
      status: 'available',
      mainFile: 'gs://b/runs/r1/claude-code/s1.jsonl',
      folder: 'gs://b/runs/r1/claude-code/s1/',
      bytes: 1,
      sourceBytes: 1,
      uploadedAt: '2027-01-01T00:00:00.000Z',
      expiresAt: '2027-04-01T00:00:00.000Z',
    } as const;
    const doc = session({ transcriptArchive: archive });
    expect(resumeUriFor(doc, new Date('2027-03-30T00:00:00Z'))).toBeDefined();
    expect(resumeUriFor(doc, new Date('2027-03-31T00:00:00Z'))).toBeUndefined();
    expect(
      resumeUriFor(session({ transcriptArchive: { status: 'deleted' } })),
    ).toBeUndefined();
  });

  it('returns undefined for claude subagent sessions', () => {
    expect(
      resumeUriFor(
        session({
          agent: 'claude-code',
          sessionId: 'parent-uuid--subagent--a889900',
          transcriptGcsUri:
            'gs://b/runs/work:01ABC%2Fr1/claude-code/subagents/parent-uuid--subagent--a889900.jsonl',
        }),
      ),
    ).toBeUndefined();
  });
  it('prefers resumeGcsUri over transcriptGcsUri when both exist', () => {
    const doc = session({
      agent: 'opencode',
      transcriptGcsUri: 'gs://b/runs/r1/opencode/s1.jsonl',
      resumeGcsUri: 'gs://b/runs/r1/opencode/s1.export.json',
    });
    expect(resumeUriFor(doc)).toBe('gs://b/runs/r1/opencode/s1.export.json');
  });

  it('falls back to transcriptGcsUri for claude and codex, never antigravity', () => {
    expect(resumeUriFor(session({ agent: 'claude-code' }))).toBe(
      'gs://b/runs/work:01ABC%2Fr1/claude-code/s1.jsonl',
    );
    expect(
      resumeUriFor(
        session({
          agent: 'antigravity',
          transcriptGcsUri: 'gs://b/runs/work:01ABC%2Fr1/antigravity/s1.jsonl',
        }),
      ),
    ).toBeUndefined();
  });
});

// Matches vitest-setup.ts's default AGENT_LCARS_CONTROL_PLANE_REPOSITORIES
// (and its paired AGENT_LCARS_WATCHED_REPOS), so no extra config is needed
// to clear `forbiddenReason`'s repository check.
const REPO = 'jlapenna/agent-lcars';
const NOW = '2026-09-04T00:00:00.000Z';
const ANCHOR = { repo: REPO, issue: 42 };
const RUN_1 = `${REPO}#42/r1`;

const spec = {
  title: 'Fix the widget',
  description: 'A GitHub-anchored item.',
  pipeline: 'claude',
  target: { repo: REPO },
};

const operator = {
  principal: 'github:jlapenna',
  subject: 'github:jlapenna',
  scopes: new Set(['work.operator'] as const),
  pipelines: ['claude'],
  via: 'session' as const,
};

function fixture(over: Partial<WorkContext> = {}) {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, { now: () => NOW });
  const context: WorkContext = {
    principal: operator,
    runtime: {
      store,
      orchestrator,
      drain: async () => ({ dispatched: [], reported: [], failed: [] }),
    } as unknown as WorkContext['runtime'],
    sessionsFor: async () => [],
    getSessionDoc: async () => undefined,
    sessionDocsForRuns: async () => [],
    cliSessions: async () => ({ sessions: [], warnings: [] }),
    scheduleStore: new MemoryScheduleStore(),
    grants: () => [],
    now: () => new Date(NOW),
    ...over,
  };
  return { store, orchestrator, context };
}

/** Admits `ANCHOR` with one finished, parked run (`RUN_1`) -- the
 *  precondition every "replies to a GitHub-anchored task" case below
 *  shares. */
async function parkGithubTask(orchestrator: Orchestrator): Promise<void> {
  const outcome = await orchestrator.request({
    taskId: ANCHOR,
    requestId: 'first',
    pipeline: 'claude',
    params: { mode: 'implement' },
    work: { origin: { principal: 'github:jlapenna', channel: 'github' }, spec },
  });
  if (isRefusal(outcome)) throw new Error('unexpected refusal in fixture');
  await orchestrator.report(decidedRun(outcome).runId, {
    ok: true,
    summary: 'park',
  });
}

/** A minimal, valid `IssueAgentSessionDoc`, mirroring this file's own
 *  `session()` helper above. */
function sessionDoc(over: Partial<SessionDoc> = {}): SessionDoc {
  return {
    source: 'issue-agent',
    sessionId: 'sess-1',
    agent: 'claude-code',
    liveness: 'ended',
    startedAt: NOW,
    lastActivityAt: NOW,
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...over,
  } as SessionDoc;
}

describe('requestReply', () => {
  it('does not infer an API intervention from reply text, principal or channel', async () => {
    const { store, orchestrator, context } = fixture();
    await parkGithubTask(orchestrator);
    const outcome = await requestReply(context, {
      task: ANCHOR,
      text: 'Continue',
      channel: 'api',
      principal: 'forged-caller',
      requestId: 'unstamped',
    });
    expect(outcome.ok).toBe(true);
    const admitted = await store.readActiveRun(ANCHOR);
    expect(admitted?.events[0].intervention).toBeUndefined();
  });

  it.each(['urgent', 'background'] as const)(
    'carries the newest %s run priority into a reply',
    async (priority) => {
      const { store, orchestrator, context } = fixture();
      const outcome = await orchestrator.request({
        taskId: ANCHOR,
        requestId: 'priority-first',
        pipeline: 'claude',
        priority,
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: { ...spec, priority },
        },
      });
      if (isRefusal(outcome)) throw new Error(outcome.reason);
      await orchestrator.report(decidedRun(outcome).runId, {
        ok: true,
        summary: 'park',
      });
      expect(
        await requestReply(context, {
          task: ANCHOR,
          text: 'Continue',
          channel: 'github',
          principal: 'github:jlapenna',
          ref: 'priority-reply',
        }),
      ).toMatchObject({ ok: true });
      expect(await store.readActiveRun(ANCHOR)).toMatchObject({
        priority,
        runId: `${REPO}#42/r2`,
      });
    },
  );
  it('keeps the newest generation provider when history is returned in document order', async () => {
    const { store, orchestrator, context } = fixture({
      principal: { ...operator, pipelines: ['claude', 'opencode'] },
    });
    for (let generation = 1; generation <= 10; generation++) {
      const outcome = await orchestrator.request({
        taskId: ANCHOR,
        requestId: `generation-${generation}`,
        pipeline: generation === 10 ? 'opencode' : 'claude',
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec,
        },
      });
      if (isRefusal(outcome)) throw new Error(outcome.reason);
      await orchestrator.report(decidedRun(outcome).runId, {
        ok: true,
        summary: 'park',
      });
    }
    const history = await store.listRuns(ANCHOR);
    history.sort((left, right) => left.runId.localeCompare(right.runId));
    expect(history.at(-1)?.runId).toMatch(/\/r9$/);
    vi.spyOn(store, 'listRuns').mockResolvedValue(history);
    const outcome = await requestReply(context, {
      task: ANCHOR,
      text: 'Continue the task.',
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'comment-generation-11',
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(await store.readActiveRun(ANCHOR)).toMatchObject({
      pipeline: 'opencode',
    });
  });

  it('switches an explicitly selected provider while queued and preserves the specification', async () => {
    const { store, orchestrator, context } = fixture({
      principal: { ...operator, pipelines: ['claude', 'opencode'] },
      sessionDocsForRuns: async () => {
        throw new Error('a provider switch must not resume another CLI');
      },
    });
    const first = await orchestrator.request({
      taskId: ANCHOR,
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });
    if (isRefusal(first)) throw new Error(first.reason);
    const old = decidedRun(first);
    await store.enqueueRun({ runId: old.runId, now: NOW });
    await orchestrator.confirmDispatch(old.runId);
    const outcome = await requestReply(context, {
      task: ANCHOR,
      pipeline: 'opencode',
      text: '/opencode Retry the original task.',
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'comment-switch-1',
    });
    expect(outcome).toMatchObject({ ok: true, resumed: false });
    expect(await store.readRun(old.runId)).toMatchObject({ state: 'canceled' });
    expect(await store.readActiveRun(ANCHOR)).toMatchObject({
      pipeline: 'opencode',
      sessionDecision: { reason: 'provider-changed' },
      params: { reply: '/opencode Retry the original task.' },
    });
    expect((await store.readTask(ANCHOR))?.task.work).toEqual(first.task.work);
  });

  it('does not replace queued work for a provider the caller cannot use', async () => {
    const { store, orchestrator, context } = fixture();
    const first = await orchestrator.request({
      taskId: ANCHOR,
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });
    if (isRefusal(first)) throw new Error(first.reason);
    const old = decidedRun(first);
    await store.enqueueRun({ runId: old.runId, now: NOW });
    await orchestrator.confirmDispatch(old.runId);
    expect(
      await requestReply(context, {
        task: ANCHOR,
        pipeline: 'opencode',
        text: 'switch',
        channel: 'github',
        principal: 'github:jlapenna',
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(await store.readActiveRun(ANCHOR)).toMatchObject({
      runId: old.runId,
    });
    expect(await store.listRuns(ANCHOR)).toHaveLength(1);
  });

  it('replies to a GitHub-anchored task', async () => {
    const { store, orchestrator, context } = fixture({
      sessionDocsForRuns: async () => [
        sessionDoc({
          sessionId: 'sess-1',
          intentId: RUN_1,
          transcriptGcsUri: 'gs://b/runs/x/claude-code/sess-1.jsonl',
        }),
      ],
    });
    await parkGithubTask(orchestrator);

    const outcome = await requestReply(context, {
      task: ANCHOR,
      text: 'Use Firestore.',
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'https://github.com/octo/example/issues/42#issuecomment-1',
    });

    expect(outcome).toMatchObject({ ok: true, resumed: true });
    const runId = (outcome as { ok: true; runId: string }).runId;
    const run = await store.readRun(runId);
    expect(run?.params).toMatchObject({
      mode: 'reply',
      reply: 'Use Firestore.',
      replyChannel: 'github',
      replyPrincipal: 'github:jlapenna',
    });
  });

  it.each(['fresh start', 'provider switch', 'failed startup'] as const)(
    'looks back for an issue archive only within the same conversation after a %s',
    async (scenario) => {
      const { orchestrator, context } = fixture({
        principal: { ...operator, pipelines: ['claude', 'codex'] },
        sessionDocsForRuns: async () => [session({ intentId: RUN_1 })],
      });
      await parkGithubTask(orchestrator);
      const request = {
        task: ANCHOR,
        text: 'Continue',
        channel: 'github' as const,
        principal: 'github:jlapenna',
      };
      const first = await requestReply(context, {
        ...request,
        resume: scenario !== 'fresh start',
        pipeline: scenario === 'provider switch' ? 'codex' : 'claude',
      });
      if (!first.ok) throw new Error(first.message);
      await orchestrator.report(first.runId, { ok: false });
      if (scenario === 'provider switch') {
        const back = await requestReply(context, {
          ...request,
          pipeline: 'claude',
        });
        if (!back.ok) throw new Error(back.message);
        await orchestrator.report(back.runId, { ok: false });
      }
      expect(await requestReply(context, request)).toMatchObject({
        ok: true,
        resumed: scenario === 'failed startup',
      });
    },
  );

  it('stores a complete GitHub-sized reply whole', async () => {
    const { store, orchestrator, context } = fixture();
    await parkGithubTask(orchestrator);
    // A 65,536-character GitHub comment; the retired slice kept 16,384.
    const text = 'x'.repeat(65_536);

    const outcome = await requestReply(context, {
      task: ANCHOR,
      text,
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'https://github.com/octo/example/issues/42#issuecomment-2',
    });

    expect(outcome).toMatchObject({ ok: true });
    const runId = (outcome as { ok: true; runId: string }).runId;
    expect((await store.readRun(runId))?.params?.['reply']).toBe(text);
  });

  it('refuses a reply past the runner byte budget instead of cutting it', async () => {
    const { store, orchestrator, context } = fixture();
    await parkGithubTask(orchestrator);

    const outcome = await requestReply(context, {
      task: ANCHOR,
      text: 'x'.repeat(WORK_PARAM_TEXT_MAX_BYTES),
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'https://github.com/octo/example/issues/42#issuecomment-3',
    });

    expect(outcome).toMatchObject({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: expect.stringContaining('serialized text budget'),
    });
    expect(await store.listRuns(ANCHOR)).toHaveLength(1);
  });

  it('admits an authorized OpenCode reply after a settled OpenCode run whose PR delivery is still waiting', async () => {
    const { store, orchestrator, context } = fixture({
      principal: { ...operator, pipelines: ['codex', 'opencode'] },
      sessionDocsForRuns: async () => [
        sessionDoc({
          sessionId: 'sess-oc-1',
          agent: 'opencode',
          intentId: RUN_1,
          transcriptGcsUri: 'gs://b/runs/r1/opencode/sess-oc-1.jsonl',
          resumeGcsUri: 'gs://b/runs/r1/opencode/sess-oc-1.export.json',
        }),
      ],
    });
    // #2890's shape: the immutable Work was opened as Codex, but the current
    // routing -- and the newest run -- is OpenCode. `requestRun` never rechecks
    // a run's pipeline against the immutable spec, so this is the honest state.
    const first = await orchestrator.request({
      taskId: ANCHOR,
      requestId: 'first',
      pipeline: 'opencode',
      params: { mode: 'implement' },
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec: { ...spec, pipeline: 'codex' },
      },
    });
    if (isRefusal(first)) throw new Error(first.reason);
    const run = decidedRun(first);
    // Finish successfully with no `park` summary: the run settled and its
    // `activeRunId` cleared, but the PR it opened has not merged, so the
    // delivery binding stays `waiting` -- which still derives item `running`.
    await orchestrator.report(run.runId, { ok: true });
    const settled = await store.readTask(ANCHOR);
    if (settled === undefined) throw new Error('settled task missing');
    expect(settled.task.activeRunId).toBeUndefined();

    const delivery = {
      runId: run.runId,
      repo: REPO,
      number: 42,
      baseRef: 'main',
      head: '0'.repeat(40),
      state: 'waiting' as const,
      observedAt: NOW,
    };
    await store.apply({
      expectedRevision: settled.revision,
      decision: {
        task: { ...settled.task, delivery },
        run: { ...(await store.readRun(run.runId))!, delivery },
        outbox: [],
      },
    });
    expect(
      deriveItemState(
        { ...settled.task, delivery },
        await store.listRuns(ANCHOR),
      ),
    ).toBe('running');

    const outcome = await requestReply(context, {
      task: ANCHOR,
      text: 'Also cover the merged follow-up.',
      channel: 'github',
      principal: 'github:jlapenna',
      ref: 'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-2',
    });

    expect(outcome).toMatchObject({
      ok: true,
      resumed: true,
      runId: `${REPO}#42/r2`,
    });
    const admitted = await store.readActiveRun(ANCHOR);
    expect(admitted?.runId).toBe(`${REPO}#42/r2`);
    expect(admitted?.pipeline).toBe('opencode');
    // The exact human turn is preserved and ordinary OpenCode resume is chosen.
    expect(admitted?.params).toMatchObject({
      mode: 'reply',
      reply: 'Also cover the merged follow-up.',
      replyChannel: 'github',
      replyPrincipal: 'github:jlapenna',
      resumeSessionId: 'sess-oc-1',
      resumeTranscriptGcsUri: 'gs://b/runs/r1/opencode/sess-oc-1.export.json',
    });
    // The comment address is provenance on the idempotent request id only.
    expect(admitted?.requestId).toBe(
      'reply:https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-2',
    );
    expect(admitted?.params).not.toHaveProperty('replyRef');
    // The immutable Work is untouched and the waiting delivery is carried
    // forward -- the reply must neither rewrite Work nor forge a fresh delivery.
    expect((await store.readTask(ANCHOR))?.task.work).toEqual(first.task.work);
    expect((await store.readRun(run.runId))?.delivery).toEqual(delivery);
    expect((await store.readTask(ANCHOR))?.task.delivery).toMatchObject({
      state: 'waiting',
      runId: run.runId,
    });
  });

  it('still refuses a reply while a same-provider queued run is live', async () => {
    const { store, orchestrator, context } = fixture();
    const first = await orchestrator.request({
      taskId: ANCHOR,
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });
    if (isRefusal(first)) throw new Error(first.reason);
    const old = decidedRun(first);
    await store.enqueueRun({ runId: old.runId, now: NOW });
    await orchestrator.confirmDispatch(old.runId);
    expect(
      await requestReply(context, {
        task: ANCHOR,
        text: 'Continue now.',
        channel: 'github',
        principal: 'github:jlapenna',
        ref: 'comment-busy-1',
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT', message: 'task-busy' });
    expect(await store.readActiveRun(ANCHOR)).toMatchObject({
      runId: old.runId,
    });
  });

  it('refuses a reply for a task that does not exist', async () => {
    const { context } = fixture();

    await expect(
      requestReply(context, {
        task: { repo: REPO, issue: 999 },
        text: 'hi',
        channel: 'github',
        principal: 'github:jlapenna',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
});

describe('replies while a driven run works', () => {
  const TOKEN = 'a'.repeat(64);

  async function working(
    over: Partial<WorkContext> = {},
    task: TaskId = ANCHOR,
  ) {
    const f = fixture(over);
    const outcome = await f.orchestrator.request({
      taskId: task,
      requestId: 'first',
      pipeline: 'claude',
      params: { mode: 'implement' },
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });
    if (isRefusal(outcome)) throw new Error(outcome.reason);
    const { runId } = decidedRun(outcome);
    await f.store.enqueueRun({ runId, now: NOW });
    await f.orchestrator.confirmDispatch(runId);
    await f.store.claimQueuedRun({
      pipelines: ['claude'],
      now: NOW,
      claimedBy: 'runner-1',
      claimedBySubject: 'google:executor',
      tokenHash: TOKEN,
    });
    await f.orchestrator.renew(
      runId,
      TOKEN,
      true,
      undefined,
      undefined,
      'driver',
    );
    const reply = (over: Partial<ReplyRequest> = {}) =>
      requestReply(f.context, {
        task,
        text: 'Use the other API.',
        channel: 'github',
        principal: 'github:jlapenna',
        steer: true,
        ...over,
      });
    const waiting = async () =>
      (await f.store.readTask(task))?.task.waitingReplies ?? [];
    return { ...f, runId, reply, waiting };
  }

  it('hands the reply to the live run, once per comment', async () => {
    const f = await working();
    const receipt = { ok: true, runId: f.runId, resumed: false, steered: true };
    expect(await f.reply({ ref: 'comment-1' })).toEqual(receipt);
    expect(await f.reply({ ref: 'comment-1' })).toEqual(receipt);
    expect(await f.waiting()).toHaveLength(1);

    // Still the same answer once the harness has it.
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['reply:comment-1']);
    expect(await f.reply({ ref: 'comment-1' })).toEqual(receipt);
    expect(await f.waiting()).toEqual([]);
  });

  it('keeps two different messages and drops a double click', async () => {
    const f = await working();
    await f.reply();
    await f.reply();
    await f.reply({ text: 'And update the docs.' });
    expect((await f.waiting()).map(({ params }) => params['reply'])).toEqual([
      'Use the other API.',
      'And update the docs.',
    ]);
  });

  it('refuses a request ID reused for a different reply', async () => {
    const f = await working();
    expect(await f.reply({ requestId: 'k1' })).toMatchObject({ steered: true });
    expect(await f.reply({ requestId: 'k1', text: 'Other.' })).toMatchObject({
      ok: false,
      code: 'CONFLICT',
    });
  });

  it('keeps a request ID bound to its reply after the run settles', async () => {
    const f = await working();
    const receipt = await f.reply({ requestId: 'k1' });
    await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
    expect(await f.reply({ requestId: 'k1' })).toEqual(receipt);
    expect(await f.reply({ requestId: 'k1', text: 'Other.' })).toMatchObject({
      ok: false,
      code: 'CONFLICT',
    });
    expect((await f.waiting()).map(({ params }) => params['reply'])).toEqual([
      'Use the other API.',
    ]);
  });

  it('names the run that queued the reply when another took over', async () => {
    const f = await working();
    const { queueReply } = f.orchestrator;
    let successor = '';
    vi.spyOn(f.orchestrator, 'queueReply').mockImplementationOnce(
      async (...args) => {
        await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
        const next = await f.orchestrator.request({
          taskId: ANCHOR,
          requestId: 'second',
          pipeline: 'claude',
          params: { mode: 'implement' },
        });
        if (isRefusal(next)) throw new Error(next.reason);
        successor = decidedRun(next).runId;
        await f.store.enqueueRun({ runId: successor, now: NOW });
        await f.orchestrator.confirmDispatch(successor);
        await f.store.claimQueuedRun({
          pipelines: ['claude'],
          now: NOW,
          claimedBy: 'runner-1',
          claimedBySubject: 'google:executor',
          tokenHash: TOKEN,
        });
        await f.orchestrator.renew(
          successor,
          TOKEN,
          true,
          undefined,
          undefined,
          'driver',
        );
        return queueReply.apply(f.orchestrator, args);
      },
    );
    const receipt = await f.reply({ ref: 'comment-1' });
    expect(receipt).toMatchObject({ runId: successor, steered: true });
    expect(await f.reply({ ref: 'comment-1' })).toEqual(receipt);
  });

  it.each(['a successor', 'the parked item'])(
    'starts nothing when %s is canceled while its session is chosen',
    async (canceled) => {
      const native = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const f = await working({}, native);
      await f.reply({ ref: 'comment-1' });
      await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
      let latest = f.runId;
      const sessionDocsForRuns = async () => {
        if (canceled === 'a successor') {
          const next = await f.orchestrator.request({
            taskId: native,
            requestId: 'second',
            pipeline: 'claude',
            params: { mode: 'implement' },
          });
          if (isRefusal(next)) throw new Error(next.reason);
          latest = decidedRun(next).runId;
        }
        const outcome =
          canceled === 'a successor'
            ? await f.orchestrator.cancel(latest, undefined, native)
            : await f.orchestrator.close(native);
        if (isRefusal(outcome)) throw new Error(outcome.reason);
        return [];
      };
      expect(
        await admitWaitingReply({ ...f, sessionDocsForRuns }, native),
      ).toBe('nothing');
      expect(await f.store.readActiveRun(native)).toBeUndefined();
      expect(await f.waiting()).toEqual([]);
      expect((await f.store.readTask(native))?.task.runCount).toBe(
        Number(latest.split('/r').at(-1)),
      );
    },
  );

  it('keeps the reply queued when a successor parks with a form during session selection', async () => {
    const native = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
    const f = await working({}, native);
    await f.reply({ ref: 'comment-1' });
    await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
    const queued = await f.waiting();
    let formRunId: string | undefined;
    const awaitingForm = async (_workId: string, runId: string) =>
      runId === formRunId;
    const sessionDocsForRuns = async () => {
      const next = await f.orchestrator.request({
        taskId: native,
        requestId: 'second',
        pipeline: 'claude',
        params: { mode: 'implement' },
      });
      if (isRefusal(next)) throw new Error(next.reason);
      formRunId = decidedRun(next).runId;
      await f.orchestrator.report(formRunId, { ok: true, summary: 'park' });
      return [];
    };

    expect(
      await admitWaitingReply(
        { ...f, awaitingForm, sessionDocsForRuns },
        native,
      ),
    ).toBe('nothing');
    expect(await admitWaitingReply({ ...f, awaitingForm }, native)).toBe(
      'awaiting-form',
    );
    expect(await f.waiting()).toEqual(queued);
    expect((await f.store.readTask(native))?.task.runCount).toBe(2);
  });

  it('waits behind an open form', async () => {
    const native = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
    const f = await working({}, native);
    await f.reply({ ref: 'comment-1' });
    await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
    const awaitingForm = vi.fn(async () => true);
    expect(await admitWaitingReply({ ...f, awaitingForm }, native)).toBe(
      'awaiting-form',
    );
    expect(awaitingForm).toHaveBeenCalledWith(native.workId, f.runId);
    expect(await f.waiting()).toHaveLength(1);
    expect(await f.store.readActiveRun(native)).toBeUndefined();
  });

  it('keeps a question on an issue open to its answer and to a GitHub comment', async () => {
    const f = await working({ awaitingForm: async () => true });
    await f.reply({ ref: 'comment-1' });
    await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
    // Written before the question, so it waits for the round the answer starts.
    expect(
      await admitWaitingReply({ ...f, awaitingForm: async () => true }, ANCHOR),
    ).toBe('awaiting-form');
    expect(await f.reply({ expectedParkedRunId: f.runId })).toMatchObject({
      ok: false,
      message: 'Submit the open form before continuing this item.',
    });
    expect(await f.reply({ ref: 'comment-2' })).toMatchObject({ ok: true });
    expect((await f.store.readActiveRun(ANCHOR))?.runId).not.toBe(f.runId);
  });

  it('stays busy for a dispatch request, which nobody wrote to the agent', async () => {
    const f = await working();
    expect(await f.reply({ steer: undefined })).toMatchObject({
      message: 'task-busy',
    });
    expect(await f.waiting()).toEqual([]);
  });

  it('stays busy for a fresh session, and forbids an ungranted provider', async () => {
    const f = await working();
    expect(await f.reply({ resume: false })).toMatchObject({
      message: 'task-busy',
    });
    expect(await f.reply({ pipeline: 'codex' })).toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await f.waiting()).toEqual([]);
  });

  it('admits a reply nobody accepted as an ordinary run in the same session', async () => {
    const f = await working();
    await f.reply({ ref: 'comment-1', githubKind: 'pr' });
    const settled = await f.orchestrator.report(f.runId, {
      ok: true,
      summary: 'park',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    const deps = {
      ...f,
      sessionDocsForRuns: async () => [
        sessionDoc({
          intentId: f.runId,
          transcriptGcsUri: 'gs://b/r1/claude-code/sess-1.jsonl',
        }),
      ],
    };
    expect(await admitWaitingReply(deps, ANCHOR)).toBe('admitted');
    expect(await f.store.readActiveRun(ANCHOR)).toMatchObject({
      requestId: 'reply:comment-1',
      requestSource: 'caller',
      pipeline: 'claude',
      params: {
        mode: 'reply',
        reply: 'Use the other API.',
        replyPrincipal: 'github:jlapenna',
        resumeSessionId: 'sess-1',
        pullRequestWork: 'true',
      },
    });
    expect(await f.waiting()).toEqual([]);
    expect(await admitWaitingReply(deps, ANCHOR)).toBe('nothing');
    // The redelivered webhook now finds that run.
    const replay = await f.reply({ ref: 'comment-1' });
    expect(replay).toMatchObject({ ok: true, resumed: true });
    expect(replay).not.toHaveProperty('steered');
  });

  it('becomes an ordinary reply when the run settles first', async () => {
    const f = await working();
    const { queueReply } = f.orchestrator;
    vi.spyOn(f.orchestrator, 'queueReply').mockImplementationOnce(
      async (...args) => {
        await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
        return queueReply.apply(f.orchestrator, args);
      },
    );
    const outcome = await f.reply({ ref: 'comment-1' });
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome).not.toHaveProperty('steered');
    expect((await f.store.readActiveRun(ANCHOR))?.runId).not.toBe(f.runId);
  });
});
