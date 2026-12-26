import {
  decidedRun,
  isRefusal,
  MemoryStore as MemoryOrchestratorStore,
  Orchestrator,
} from '@agent-lcars/orchestrator';
import {
  agentEventDeliverySchema,
  type AgentEventSubscription,
} from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { MemoryAgentEventSubscriptionStore } from './agent-event-store';
import {
  type GithubAgentEventReads,
  queueGithubAgentEvents,
  routeGithubAgentEvents,
} from './github-agent-event-intake';
import type { PullRequestMergeability } from './github-pr-mergeability-events';
import { queueWorkEventResume } from './work-event-resume';

const DELIVERY = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
const SHA = 'c'.repeat(40);
const KEY = 'github:pr:jlapenna/homelab#7';
const repository = {
  full_name: 'jlapenna/homelab',
  html_url: 'https://github.com/jlapenna/homelab',
};

function subscription(
  id: string,
  overrides: Partial<AgentEventSubscription> = {},
): AgentEventSubscription {
  return {
    id,
    key: KEY,
    source: 'github:pr',
    target: { type: 'session', sessionId: `session-${id}`, host: 'pike' },
    createdAt: '2026-11-25T11:00:00.000Z',
    ...overrides,
  };
}

function review(login: string, association: string) {
  return {
    action: 'submitted',
    repository,
    review: {
      state: 'APPROVED',
      html_url:
        'https://github.com/jlapenna/homelab/pull/7#pullrequestreview-1',
      user: { login },
      author_association: association,
      submitted_at: '2026-11-25T11:30:00Z',
    },
    pull_request: {
      number: 7,
      html_url: 'https://github.com/jlapenna/homelab/pull/7',
    },
  };
}

function checkRun(deliveryId = DELIVERY) {
  return {
    event: 'check_run',
    deliveryId,
    receivedAt: '2026-11-25T12:00:00.000Z',
    payload: {
      action: 'completed',
      repository,
      check_run: {
        head_sha: SHA,
        completed_at: '2026-11-25T11:58:00Z',
        pull_requests: [{ number: 7, head: { sha: SHA } }],
      },
    },
  };
}

function threadResolved() {
  return {
    event: 'pull_request_review_thread',
    deliveryId: DELIVERY,
    receivedAt: '2026-11-25T12:00:00.000Z',
    payload: {
      action: 'resolved',
      repository,
      sender: { login: 'jlapenna' },
      pull_request: {
        number: 7,
        html_url: 'https://github.com/jlapenna/homelab/pull/7',
        user: { login: 'agent-lcars[bot]' },
        author_association: 'NONE',
      },
    },
  };
}

async function setup(
  subscriptions: AgentEventSubscription[],
  reads: Partial<GithubAgentEventReads> = {},
) {
  const store = new MemoryAgentEventSubscriptionStore();
  for (const s of subscriptions) await store.create(s);
  const listForKey = vi.spyOn(store, 'listForKey');
  let n = 0;
  const publish = vi.fn(async () => `message-${++n}`);
  const checkRuns = vi.fn(reads.checkRuns ?? (async () => []));
  const pullState = vi.fn(
    reads.pullState ?? (async () => ({ openThreads: 0, merge: 'UNKNOWN' })),
  );
  const failedStep = vi.fn(reads.failedStep ?? (async () => undefined));
  const pullHeadSha = vi.fn(reads.pullHeadSha ?? (async () => SHA));
  const resumeWork = vi.fn(async () => ({ outcome: 'queued' as const }));
  const drain = vi.fn(async () => undefined);
  return {
    store,
    resumeWork,
    drain,
    listForKey,
    publish,
    checkRuns,
    pullState,
    failedStep,
    pullHeadSha,
    deps: {
      store,
      publisher: { publish },
      resumeWork,
      drain,
      reads: { checkRuns, pullState, failedStep, pullHeadSha },
      readMergeability: async (
        _repository: string,
        _number: number,
      ): Promise<PullRequestMergeability> => ({
        state: 'open',
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'blocked',
      }),
    },
  };
}

function notices(publish: ReturnType<typeof vi.fn>) {
  return publish.mock.calls.map(
    ([data]) =>
      agentEventDeliverySchema.parse(
        JSON.parse((data as Buffer).toString('utf8')),
      ).event,
  );
}

describe('routeGithubAgentEvents', () => {
  it('delivers shared-account comments to peers while an exact write receipt is pending, confirmed or expired', async () => {
    const author = subscription('writer', { excludeSelf: true });
    const peer = subscription('peer', {
      excludeSelf: true,
      target: { type: 'work', workId: 'other' },
    });
    const ending = subscription('ending', {
      excludeSelf: true,
      target: author.target,
      until: 'comment',
    });
    const f = await setup([author, peer, ending]);
    const input = {
      key: KEY,
      operation: 'b383d252-6738-4f46-b0c1-6d80f4561316',
    };
    await f.store.recordComment(author.target, input, Date.now());
    function created(n: number) {
      return {
        event: 'issue_comment',
        deliveryId: `gh-comment-${n}`,
        receivedAt: new Date().toISOString(),
        payload: {
          action: 'created',
          repository,
          issue: {
            number: 7,
            html_url: repository.html_url + '/pull/7',
            pull_request: {},
          },
          comment: {
            id: n,
            html_url: repository.html_url + '/pull/7#issuecomment-' + n,
            user: { login: 'jlapenna' },
            author_association: 'OWNER',
          },
        },
      };
    }
    expect(
      (await routeGithubAgentEvents(created(1), f.deps)).events[0].outcome,
    ).toBe('receipt-pending');
    expect(f.resumeWork).toHaveBeenCalledTimes(1);
    expect(f.publish).toHaveBeenCalledTimes(1); // --until still ends the author's other watch.
    await f.store.recordComment(
      author.target,
      { ...input, commentId: '1' },
      Date.now(),
    );
    await routeGithubAgentEvents(created(1), f.deps);
    expect(f.resumeWork).toHaveBeenCalledTimes(1);
    expect(f.publish).toHaveBeenCalledTimes(1);
    await f.store.recordComment(
      author.target,
      { ...input, operation: 'e50ec3e9-16e9-4d19-9b7b-60f10153516e' },
      Date.now() - 61_000,
    );
    await routeGithubAgentEvents(created(2), f.deps);
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.resumeWork).toHaveBeenCalledTimes(2);
  });

  it('routes known mergeability before retrying an unknown PR, without duplicate notices on retry', async () => {
    const { deps, publish } = await setup([
      subscription('a'),
      subscription('b', { key: 'github:pr:jlapenna/homelab#8' }),
    ]);
    let pending = true;
    deps.readMergeability = async (_repository: string, number: number) => ({
      state: 'open',
      head: { sha: SHA },
      base: { ref: 'main', sha: SHA },
      mergeable: number === 8 && pending ? null : false,
      mergeable_state: number === 8 && pending ? 'unknown' : 'dirty',
    });
    const push = {
      event: 'push',
      deliveryId: DELIVERY,
      receivedAt: '2026-11-25T12:00:00Z',
      payload: {
        repository,
        ref: 'refs/heads/main',
        deleted: false,
        sender: { login: 'jlapenna' },
      },
    };
    await expect(routeGithubAgentEvents(push, deps)).rejects.toMatchObject({
      message: expect.stringContaining('failed to route'),
      errors: [{ name: 'MergeabilityPendingError' }],
    });
    expect(publish).toHaveBeenCalledTimes(1);
    pending = false;
    await routeGithubAgentEvents(push, deps);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('resumes a Work a dispatched run subscribed to the pull request, then drains (#3570)', async () => {
    const store = new MemoryOrchestratorStore();
    const orchestrator = new Orchestrator(store, {
      now: () => '2026-11-25T12:00:00.000Z',
    });
    const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const first = await orchestrator.request({
      taskId: { workId },
      requestId: 'req-1',
      pipeline: 'claude',
      work: { spec: { title: 'waits on a review' } },
      params: { mode: 'implement' },
    });
    if (isRefusal(first)) throw new Error(first.reason);
    await orchestrator.report(decidedRun(first).runId, {
      ok: true,
      summary: 'park',
    });
    const { deps, publish, drain } = await setup([
      subscription('w', { target: { type: 'work', workId } }),
    ]);
    const result = await routeGithubAgentEvents(
      {
        event: 'pull_request_review',
        deliveryId: DELIVERY,
        receivedAt: '2026-11-25T12:00:00.000Z',
        payload: review('jlapenna', 'OWNER'),
      },
      { ...deps, resumeWork: queueWorkEventResume(orchestrator) },
    );
    expect(result.events).toEqual([
      expect.objectContaining({
        kind: 'review',
        outcome: 'routed',
        published: 0,
      }),
    ]);
    expect(publish).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledTimes(1);
    expect(
      (await store.readTask({ workId }))?.task.eventResumes?.pending,
    ).toEqual([
      expect.objectContaining({
        deliveryId: `w:github.${DELIVERY}.review`,
        notice: expect.stringContaining(
          `[lcars-event] ${KEY} review by jlapenna`,
        ),
      }),
    ]);
  });

  it('does not drain when no Work resumed', async () => {
    const { deps, drain } = await setup([subscription('a')]);
    await routeGithubAgentEvents(
      {
        event: 'pull_request_review',
        deliveryId: DELIVERY,
        receivedAt: '2026-11-25T12:00:00.000Z',
        payload: review('jlapenna', 'OWNER'),
      },
      deps,
    );
    expect(drain).not.toHaveBeenCalled();
  });

  it('routes a trusted review to the key’s subscribers with one lookup', async () => {
    const { deps, publish, listForKey } = await setup([
      subscription('a'),
      subscription('b', { kinds: ['merged'] }),
    ]);
    const result = await routeGithubAgentEvents(
      {
        event: 'pull_request_review',
        deliveryId: DELIVERY,
        receivedAt: '2026-11-25T12:00:00.000Z',
        payload: review('jlapenna', 'OWNER'),
      },
      deps,
    );
    expect(listForKey).toHaveBeenCalledTimes(1);
    expect(result.events).toEqual([
      {
        key: KEY,
        kind: 'review',
        outcome: 'routed',
        eventId: `github.${DELIVERY}.review`,
        published: 1,
      },
    ]);
    expect(notices(publish)).toEqual([
      {
        id: `github.${DELIVERY}.review`,
        key: KEY,
        kind: 'review',
        actor: 'jlapenna',
        detail: 'approved - 0 open threads',
        link: 'https://github.com/jlapenna/homelab/pull/7#pullrequestreview-1',
        occurredAt: '2026-11-25T11:30:00Z',
      },
    ]);
  });

  it('routes nothing, and reads nothing, for a review from outside the allowed associations', async () => {
    const { deps, publish, listForKey } = await setup([subscription('a')]);
    const result = await routeGithubAgentEvents(
      {
        event: 'pull_request_review',
        deliveryId: DELIVERY,
        receivedAt: '2026-11-25T12:00:00.000Z',
        payload: review('drive-by', 'CONTRIBUTOR'),
      },
      deps,
    );
    expect(result.events).toEqual([]);
    expect(listForKey).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('is idempotent per delivery: a redelivery publishes nothing more', async () => {
    const { deps, publish } = await setup([subscription('a')]);
    const delivery = {
      event: 'pull_request_review',
      deliveryId: DELIVERY,
      receivedAt: '2026-11-25T12:00:00.000Z',
      payload: review('jlapenna', 'OWNER'),
    };
    await routeGithubAgentEvents(delivery, deps);
    const again = await routeGithubAgentEvents(
      { ...delivery, receivedAt: '2026-11-25T12:05:00.000Z' },
      deps,
    );
    expect(publish).toHaveBeenCalledTimes(1);
    expect(again.events).toEqual([
      expect.objectContaining({ outcome: 'routed', published: 0 }),
    ]);
  });

  describe('no-subscriber fast path', () => {
    it('stops after one lookup and makes no GitHub read when nobody subscribed', async () => {
      const { deps, publish, listForKey, checkRuns } = await setup([
        subscription('other', { key: 'github:pr:jlapenna/homelab#8' }),
      ]);
      const result = await routeGithubAgentEvents(checkRun(), deps);
      expect(listForKey).toHaveBeenCalledTimes(1);
      expect(checkRuns).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(result.events).toEqual([
        { key: KEY, kind: 'checks-finished', outcome: 'no-subscriber' },
      ]);
    });

    it('makes no GitHub read for a subscriber that wants other kinds', async () => {
      const { deps, pullState, publish } = await setup([
        subscription('a', { kinds: ['thread'] }),
      ]);
      const result = await routeGithubAgentEvents(threadResolved(), deps);
      expect(pullState).not.toHaveBeenCalled();
      expect(result.events.map((e) => [e.kind, e.outcome])).toEqual([
        ['thread', 'routed'],
        ['threads-resolved', 'no-subscriber'],
      ]);
      expect(publish).toHaveBeenCalledTimes(1);
    });
  });

  describe('checks-finished', () => {
    it('routes once every check run on the head is complete', async () => {
      const { deps, publish, checkRuns } = await setup([subscription('a')], {
        checkRuns: async () => [
          {
            id: 11,
            name: 'check-11',
            status: 'completed',
            conclusion: 'success',
          },
          {
            id: 12,
            name: 'check-12',
            status: 'completed',
            conclusion: 'failure',
          },
        ],
      });
      await routeGithubAgentEvents(checkRun(), deps);
      expect(checkRuns).toHaveBeenCalledWith('jlapenna/homelab', SHA);
      expect(notices(publish)).toEqual([
        expect.objectContaining({
          id: `github.checks.${SHA}.12`,
          kind: 'checks-finished',
          detail: '1 failed: check-12 - 0 open threads',
          link: 'https://github.com/jlapenna/homelab/pull/7/checks',
        }),
      ]);
      expect(notices(publish)[0]).not.toHaveProperty('actor');
    });

    it('reads the outcome before a checks-finished:failed selector decides', async () => {
      const runs = (conclusion: string) => async () => [
        { id: 11, name: 'check-11', status: 'completed', conclusion },
      ];
      const failedOnly = subscription('a', {
        kinds: ['checks-finished:failed'],
      });
      const passed = await setup([failedOnly], {
        checkRuns: runs('success'),
      });
      await routeGithubAgentEvents(checkRun(), passed.deps);
      expect(passed.checkRuns).toHaveBeenCalled();
      expect(passed.publish).not.toHaveBeenCalled();

      const failed = await setup([failedOnly], { checkRuns: runs('failure') });
      await routeGithubAgentEvents(checkRun(), failed.deps);
      expect(notices(failed.publish)).toEqual([
        expect.objectContaining({
          kind: 'checks-finished',
          detail: '1 failed: check-11 - 0 open threads',
        }),
      ]);
    });

    it('names the failed step, the open threads and the merge state', async () => {
      const failing = (name: string, id: number, app = 'github-actions') => ({
        id,
        name,
        status: 'completed',
        conclusion: 'failure',
        app,
      });
      const { deps, publish, failedStep } = await setup([subscription('a')], {
        checkRuns: async () => [
          failing('Verify', 21),
          failing('Full verification (console)', 12),
          // Another app's check comes first and has no job to look up.
          failing('CodeQL', 3, 'github-advanced-security'),
        ],
        failedStep: async (_repository, jobId) =>
          jobId === 12 ? 'Check contracts' : undefined,
        pullState: async () => ({ openThreads: 1, merge: 'BLOCKED' }),
      });
      await routeGithubAgentEvents(checkRun(), deps);
      expect(notices(publish)[0]).toMatchObject({
        detail:
          '3 failed: CodeQL, Full verification console at Check contracts, Verify - 1 open thread, merge blocked',
      });
      expect(failedStep.mock.calls).toEqual([['jlapenna/homelab', 12]]);
    });

    it('still delivers when the optional reads fail', async () => {
      const refuse = async () => {
        throw new Error('rate limited');
      };
      const { deps, publish } = await setup([subscription('a')], {
        checkRuns: async () => [
          {
            id: 9,
            name: 'E2E',
            status: 'completed',
            conclusion: 'failure',
            app: 'github-actions',
          },
        ],
        failedStep: refuse,
        pullState: refuse,
      });
      await routeGithubAgentEvents(checkRun(), deps);
      expect(notices(publish)[0]).toMatchObject({ detail: '1 failed: E2E' });
    });

    it('coalesces completions that see the same finished set into one notice', async () => {
      const { deps, publish } = await setup([subscription('a')], {
        checkRuns: async () => [
          {
            id: 11,
            name: 'check-11',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      });
      await routeGithubAgentEvents(checkRun(), deps);
      await routeGithubAgentEvents(
        checkRun('72d3162e-cc78-11e3-81ab-4c9367dc0959'),
        deps,
      );
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('routes nothing when the pull request has moved past the checked commit', async () => {
      // A canceled run's completion can wait in the queue past a push; its
      // checks belong to the old commit and must not report on the new one.
      const { deps, publish, pullHeadSha } = await setup([subscription('a')], {
        pullHeadSha: async () => 'd'.repeat(40),
        checkRuns: async () => [
          {
            id: 11,
            name: 'check-11',
            status: 'completed',
            conclusion: 'cancelled',
          },
        ],
      });
      expect((await routeGithubAgentEvents(checkRun(), deps)).events).toEqual([
        { key: KEY, kind: 'checks-finished', outcome: 'not-derived' },
      ]);
      expect(pullHeadSha).toHaveBeenCalledWith('jlapenna/homelab', 7);
      expect(publish).not.toHaveBeenCalled();
    });

    it('routes nothing while a check is still running, or when the read fails', async () => {
      const running = await setup([subscription('a')], {
        checkRuns: async () => [
          {
            id: 11,
            name: 'check-11',
            status: 'completed',
            conclusion: 'success',
          },
          { id: 12, name: 'check-12', status: 'queued', conclusion: null },
        ],
      });
      expect(
        (await routeGithubAgentEvents(checkRun(), running.deps)).events,
      ).toEqual([
        { key: KEY, kind: 'checks-finished', outcome: 'not-derived' },
      ]);
      expect(running.publish).not.toHaveBeenCalled();

      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const failing = await setup([subscription('a')], {
        checkRuns: async () => {
          throw new Error('GitHub unavailable');
        },
      });
      expect(
        (await routeGithubAgentEvents(checkRun(), failing.deps)).events,
      ).toEqual([
        { key: KEY, kind: 'checks-finished', outcome: 'not-derived' },
      ]);
    });
  });

  it('stops routing derived events to a watch ended by the same webhook', async () => {
    const { deps, publish, store } = await setup([
      subscription('a', { until: 'thread:resolved' }),
      subscription('b'),
    ]);
    await routeGithubAgentEvents(threadResolved(), deps);
    expect(await store.get('a')).toBeUndefined();
    expect(notices(publish).map((e) => e.kind)).toEqual([
      'thread',
      'thread',
      'threads-resolved',
    ]);
  });

  it('routes threads-resolved only when no unresolved thread remains', async () => {
    const open = await setup([subscription('a')], {
      pullState: async () => ({ openThreads: 1, merge: 'BLOCKED' }),
    });
    await routeGithubAgentEvents(threadResolved(), open.deps);
    expect(notices(open.publish).map((e) => e.kind)).toEqual(['thread']);

    const resolved = await setup([subscription('a')]);
    await routeGithubAgentEvents(threadResolved(), resolved.deps);
    expect(notices(resolved.publish).map((e) => e.kind)).toEqual([
      'thread',
      'threads-resolved',
    ]);
    expect(resolved.pullState).toHaveBeenCalledWith('jlapenna/homelab', 7);
  });

  it('reserves a failed ending notice for retry while its peer gets both events', async () => {
    const { deps, publish, store } = await setup([
      subscription('a', { until: 'thread:resolved' }),
      subscription('b'),
    ]);
    publish.mockRejectedValueOnce(new Error('temporary publish failure'));
    await expect(
      routeGithubAgentEvents(threadResolved(), deps),
    ).rejects.toThrow('failed to route');
    expect(await store.get('a')).toBeDefined();
    expect(publish).toHaveBeenCalledTimes(3);
    await routeGithubAgentEvents(threadResolved(), deps);
    expect(await store.get('a')).toBeUndefined();
    expect(notices(publish).map((event) => event.kind)).toEqual([
      'thread',
      'thread',
      'threads-resolved',
      'thread',
    ]);
  });

  describe('ready-to-merge', () => {
    it('stops before the readiness read if a check ended the last watch', async () => {
      const { deps, publish } = await setup(
        [subscription('a', { until: 'checks-finished:passed' })],
        {
          checkRuns: async () => [
            {
              id: 12,
              name: 'Verify',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        },
      );
      const read = vi.spyOn(deps, 'readMergeability');
      await routeGithubAgentEvents(checkRun(), deps);
      expect(read).not.toHaveBeenCalled();
      expect(notices(publish).map((event) => event.kind)).toEqual([
        'checks-finished',
      ]);
    });

    it('uses GitHub mergeability even when an optional check failed', async () => {
      const { deps, publish } = await setup(
        [
          subscription('a', { kinds: ['ready-to-merge'] }),
          subscription('b', {
            kinds: ['checks-finished:failed'],
          }),
        ],
        {
          checkRuns: async () => [
            {
              id: 12,
              name: 'Optional',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
      );
      deps.readMergeability = async () => ({
        state: 'open',
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
      });
      await routeGithubAgentEvents(checkRun(), deps);
      expect(notices(publish).map((event) => event.kind)).toEqual([
        'checks-finished',
        'ready-to-merge',
      ]);
    });

    it('routes once per head when clean without auto-merge across review and checks', async () => {
      const { deps, publish } = await setup(
        [
          subscription('a', {
            kinds: [
              'review:changes_requested',
              'checks-finished:failed',
              'ready-to-merge',
              'merged',
            ],
          }),
        ],
        {
          checkRuns: async () => [
            {
              id: 10,
              name: 'Verify',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        },
      );
      deps.readMergeability = async () => ({
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
      });
      await routeGithubAgentEvents(
        {
          event: 'pull_request_review',
          deliveryId: DELIVERY,
          receivedAt: '2026-11-25T12:00:00Z',
          payload: review('agent-lcars-reviewer[bot]', 'NONE'),
        },
        deps,
      );
      expect(notices(publish).map((e) => [e.kind, e.id])).toEqual([
        ['ready-to-merge', `github.ready-to-merge.${SHA}`],
      ]);
      // A subsequent all-passed check_run on the same head coalesces via the
      // same per-head event ID and publishes nothing more.
      await routeGithubAgentEvents(checkRun(), deps);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('stays silent when auto-merge is armed or the PR is a draft', async () => {
      const { deps, publish } = await setup([
        subscription('a', { kinds: ['ready-to-merge', 'merged'] }),
      ]);
      deps.readMergeability = async () => ({
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: { merge_method: 'squash' },
      });
      await routeGithubAgentEvents(
        {
          event: 'pull_request_review',
          deliveryId: DELIVERY,
          receivedAt: '2026-11-25T12:00:00Z',
          payload: review('jlapenna', 'OWNER'),
        },
        deps,
      );
      deps.readMergeability = async () => ({
        state: 'open',
        draft: true,
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
      });
      await routeGithubAgentEvents(
        {
          event: 'pull_request_review',
          deliveryId: 'gh-review-draft',
          receivedAt: '2026-11-25T12:00:01Z',
          payload: review('jlapenna', 'OWNER'),
        },
        deps,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('routes ready-to-merge on ready_for_review when clean and no auto-merge is armed', async () => {
      const { deps, publish } = await setup([
        subscription('a', { kinds: ['ready-to-merge', 'merged'] }),
      ]);
      deps.readMergeability = async () => ({
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
      });
      await routeGithubAgentEvents(
        {
          event: 'pull_request',
          deliveryId: 'gh-ready-for-review',
          receivedAt: '2026-11-25T12:00:02Z',
          payload: {
            action: 'ready_for_review',
            repository,
            sender: { login: 'jlapenna' },
            pull_request: {
              number: 7,
              html_url: repository.html_url + '/pull/7',
              user: { login: 'jlapenna' },
              author_association: 'OWNER',
            },
          },
        },
        deps,
      );
      expect(notices(publish).map((e) => e.kind)).toEqual(['ready-to-merge']);
    });

    it('still routes ready-to-merge when checkRuns fails during a completed check_run', async () => {
      const { deps, publish } = await setup(
        [
          subscription('a', {
            kinds: ['checks-finished:failed', 'ready-to-merge', 'merged'],
          }),
        ],
        {
          checkRuns: async () => {
            throw new Error('transient listForRef error');
          },
        },
      );
      deps.readMergeability = async () => ({
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main', sha: SHA },
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
      });
      await routeGithubAgentEvents(checkRun(), deps);
      expect(notices(publish).map((e) => [e.kind, e.id])).toEqual([
        ['ready-to-merge', `github.ready-to-merge.${SHA}`],
      ]);
    });
  });

  it('throws after a failed publish so the delivery is retried', async () => {
    const { deps, publish } = await setup([subscription('a')]);
    publish.mockRejectedValueOnce(new Error('pubsub down'));
    await expect(
      routeGithubAgentEvents(
        {
          event: 'pull_request_review',
          deliveryId: DELIVERY,
          receivedAt: '2026-11-25T12:00:00.000Z',
          payload: review('jlapenna', 'OWNER'),
        },
        deps,
      ),
    ).rejects.toThrow(AggregateError);
  });
});

describe('queueGithubAgentEvents', () => {
  const envelope = {
    rawBody: Buffer.from('{}'),
    deliveryId: DELIVERY,
    eventName: 'pull_request_review',
    signature: 'sha256=x',
  };

  it('enqueues a delivery that stands for an event', async () => {
    const enqueue = vi.fn(async () => ({ outcome: 'enqueued' as const }));
    await expect(
      queueGithubAgentEvents(envelope, review('jlapenna', 'OWNER'), enqueue),
    ).resolves.toBe('enqueued');
    expect(enqueue).toHaveBeenCalledWith(envelope);
  });

  it('enqueues nothing for an untrusted actor or an unmapped delivery', async () => {
    const enqueue = vi.fn();
    await expect(
      queueGithubAgentEvents(envelope, review('drive-by', 'NONE'), enqueue),
    ).resolves.toBe('no-event');
    await expect(
      queueGithubAgentEvents(
        { ...envelope, eventName: 'pull_request' },
        { action: 'labeled' },
        enqueue,
      ),
    ).resolves.toBe('no-event');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('delays branch pushes before deriving asynchronous mergeability', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 25, 12));
    const enqueue = vi.fn(async () => ({ outcome: 'enqueued' as const }));
    await expect(
      queueGithubAgentEvents(
        { ...envelope, eventName: 'push' },
        {
          repository,
          ref: 'refs/heads/main',
          deleted: false,
          sender: { login: 'jlapenna' },
        },
        enqueue,
      ),
    ).resolves.toBe('enqueued');
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ notBefore: new Date('2026-11-25T12:00:05Z') }),
    );
  });

  it('never throws: a failed enqueue is logged', async () => {
    vi.stubEnv('FORCE_STRUCTURED_LOGGING', 'true');
    const errorLog = vi
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const enqueue = vi.fn(async () => {
      throw new Error('queue down');
    });
    await expect(
      queueGithubAgentEvents(envelope, review('jlapenna', 'OWNER'), enqueue),
    ).resolves.toBe('failed');
    const entries = errorLog.mock.calls.flatMap((call) =>
      call.flatMap((value) => {
        if (typeof value !== 'string') return [];
        try {
          return [JSON.parse(value)];
        } catch {
          return [];
        }
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        component: 'lcars-agent-events',
        source: 'github',
        stage: 'enqueue',
        outcome: 'failed',
      }),
    );
  });
});
