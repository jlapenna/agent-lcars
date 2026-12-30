import {
  decidedRun,
  isRefusal,
  MemoryStore,
  Orchestrator,
} from '@agent-lcars/orchestrator';
import { describe, expect, it } from 'vitest';

import type { OrchestratorRouteDeps } from './orchestrator-routes';
import { attemptTaggedReplyResume } from './tagged-reply-resume';

const REPO = 'jlapenna/agent-lcars';
const NOW = '2026-09-06T00:00:00.000Z';
const ISSUE = 42;

const spec = {
  title: 'Investigate the flaky test',
  description: 'It fails on CI only.',
  pipeline: 'claude',
  target: { repo: REPO },
};

function fixture() {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, { now: () => NOW });
  const deps: OrchestratorRouteDeps = {
    store,
    orchestrator,
    drain: async () => ({ dispatched: [], reported: [], failed: [] }),
  };
  return { store, orchestrator, deps };
}

/** Admits `{ repo: REPO, issue: ISSUE }` with one finished, parked run --
 *  the precondition every "resumes" case below shares. */
async function parkTask(orchestrator: Orchestrator): Promise<void> {
  const outcome = await orchestrator.request({
    taskId: { repo: REPO, issue: ISSUE },
    requestId: 'first',
    pipeline: 'claude',
    work: {
      origin: { principal: 'github:jlapenna', channel: 'github' },
      spec,
    },
  });
  if (isRefusal(outcome)) throw new Error('unexpected refusal in fixture');
  await orchestrator.report(decidedRun(outcome).runId, {
    ok: true,
    summary: 'park',
  });
}

/** Same as `parkTask`, but the run finishes ordinarily (`done`, not
 *  `parked`) -- the other anchor state the behavior table says a tagged
 *  reply must resume. */
async function finishTask(orchestrator: Orchestrator): Promise<void> {
  const outcome = await orchestrator.request({
    taskId: { repo: REPO, issue: ISSUE },
    requestId: 'first',
    pipeline: 'claude',
    work: {
      origin: { principal: 'github:jlapenna', channel: 'github' },
      spec,
    },
  });
  if (isRefusal(outcome)) throw new Error('unexpected refusal in fixture');
  await orchestrator.report(decidedRun(outcome).runId, { ok: true });
}

function delivery(overrides: {
  action?: string;
  body?: string;
  htmlUrl?: string | null;
}) {
  return {
    event: 'issue_comment',
    pipeline: 'claude' as const,
    deliveryId: 'delivery-1',
    payload: {
      action: overrides.action ?? 'created',
      repository: { full_name: REPO },
      issue: { number: ISSUE, title: 'Issue title', body: 'Issue body' },
      comment: {
        body: overrides.body ?? '@claude Use Firestore.',
        author_association: 'MEMBER',
        ...(overrides.htmlUrl === null
          ? {}
          : {
              html_url:
                overrides.htmlUrl ??
                `https://github.com/${REPO}/issues/${ISSUE}#issuecomment-1`,
            }),
      },
      sender: { login: 'jlapenna' },
    },
  };
}

describe('attemptTaggedReplyResume', () => {
  it('keeps a tagged pull request reply outside issue metrics', async () => {
    const { orchestrator, deps, store } = fixture();
    await parkTask(orchestrator);
    const event = delivery({});
    const result = await attemptTaggedReplyResume(deps, {
      ...event,
      payload: {
        ...event.payload,
        issue: { ...event.payload.issue, pull_request: {} },
      },
    });
    expect(result?.status).toBe(200);
    const run = (await store.listRuns({ repo: REPO, issue: ISSUE })).at(-1);
    expect(run?.sessionDecision?.scope).toBe('pr');
    expect(run?.params).toMatchObject({ pullRequestWork: 'true' });
  });

  it('resumes the session when a tagged comment lands on a parked anchor', async () => {
    const { orchestrator, deps, store } = fixture();
    await parkTask(orchestrator);

    const result = await attemptTaggedReplyResume(deps, delivery({}));

    expect(result).toMatchObject({ status: 200 });
    expect(result?.body['runId']).toBeDefined();
    const runs = await store.listRuns({ repo: REPO, issue: ISSUE });
    expect(runs.at(-1)?.params).toMatchObject({
      mode: 'reply',
      reply: '@claude Use Firestore.',
      replyChannel: 'github',
      replyPrincipal: 'github:jlapenna',
    });
    expect(runs.at(-1)?.params).not.toHaveProperty('pullRequestWork');
  });

  it('resumes the session when a tagged comment lands on a DONE anchor', async () => {
    const { orchestrator, deps } = fixture();
    await finishTask(orchestrator);

    const result = await attemptTaggedReplyResume(deps, delivery({}));

    expect(result).toMatchObject({ status: 200 });
    expect(result?.body['runId']).toBeDefined();
  });

  it('refuses an oversized tagged reply terminally instead of falling through to admission', async () => {
    const { orchestrator, deps, store } = fixture();
    await parkTask(orchestrator);
    // 50,000 CJK characters: within GitHub's 65,536-character comment limit
    // but past the runner's byte budget for one reply.
    const body = `@claude ${'漢'.repeat(50_000)}`;

    const result = await attemptTaggedReplyResume(deps, delivery({ body }));

    expect(result).toMatchObject({
      status: 200,
      body: { refused: 'reply-too-large' },
    });
    // Nothing persisted; the parked task and its one run still read back.
    const runs = await store.listRuns({ repo: REPO, issue: ISSUE });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.params?.['reply']).toBeUndefined();
    const task = await store.readTask({ repo: REPO, issue: ISSUE });
    expect(task?.task.activeRunId).toBeUndefined();
  });

  it('keeps a long tagged reply whole', async () => {
    const { orchestrator, deps, store } = fixture();
    await parkTask(orchestrator);
    const body = `@claude ${'x'.repeat(65_000)}`;

    expect(
      await attemptTaggedReplyResume(deps, delivery({ body })),
    ).toMatchObject({ status: 200 });
    const runs = await store.listRuns({ repo: REPO, issue: ISSUE });
    expect(runs.at(-1)?.params?.['reply']).toBe(body);
  });

  it('falls through (undefined) when the anchor has no task at all -- NOT_FOUND', async () => {
    const { deps } = fixture();

    expect(await attemptTaggedReplyResume(deps, delivery({}))).toBeUndefined();
  });

  it('falls through (undefined) when the anchor is still running -- CONFLICT/task-busy, no second run', async () => {
    const { orchestrator, deps, store } = fixture();
    // Requested but never reported -> the task stays 'running'.
    await orchestrator.request({
      taskId: { repo: REPO, issue: ISSUE },
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });

    expect(await attemptTaggedReplyResume(deps, delivery({}))).toBeUndefined();
    expect(await store.listRuns({ repo: REPO, issue: ISSUE })).toHaveLength(1);
  });

  it('falls through (undefined) when the anchor is canceled -- CONFLICT/task-closed', async () => {
    const { orchestrator, deps } = fixture();
    const outcome = await orchestrator.request({
      taskId: { repo: REPO, issue: ISSUE },
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec,
      },
    });
    if (isRefusal(outcome)) throw new Error('unexpected refusal in fixture');
    await orchestrator.cancel(decidedRun(outcome).runId);

    expect(await attemptTaggedReplyResume(deps, delivery({}))).toBeUndefined();
  });

  it('resumes a tagged reply despite a backlog of native work', async () => {
    const { orchestrator, deps } = fixture();
    await parkTask(orchestrator);
    for (let i = 0; i < 5; i++) {
      const filling = await orchestrator.request({
        taskId: { workId: `w${i}` },
        requestId: `backlog-${i}`,
        pipeline: 'claude',
        work: {
          origin: { principal: 'user:jlapenna', channel: 'console' },
          spec,
        },
      });
      expect(isRefusal(filling)).toBe(false);
    }
    expect(await attemptTaggedReplyResume(deps, delivery({}))).toMatchObject({
      status: 200,
    });
  });

  it('falls through (undefined) for a non-issue_comment event', async () => {
    const { deps } = fixture();

    expect(
      await attemptTaggedReplyResume(deps, {
        event: 'issues',
        deliveryId: 'd1',
        pipeline: 'claude',
        payload: {},
      }),
    ).toBeUndefined();
  });

  it('falls through (undefined) for a malformed payload', async () => {
    const { deps } = fixture();

    expect(
      await attemptTaggedReplyResume(deps, {
        event: 'issue_comment',
        deliveryId: 'd1',
        pipeline: 'claude',
        payload: { not: 'a valid comment payload' },
      }),
    ).toBeUndefined();
  });
});
