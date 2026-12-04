import { logger } from '@agent-lcars/logging';
import { describe, expect, it, vi } from 'vitest';

import {
  recoverStaleLcarsApproval,
  type StaleApprovalAttempt,
} from './github-stale-review-recovery';

const head = 'a'.repeat(40);
const tip = 'b'.repeat(40);
const stale = 'c'.repeat(40);
const input = {
  repo: 'jlapenna/homelab',
  number: 4201,
  reviewId: 123,
  head,
  base: 'main',
};
const automaticDismissal = 'The merge-base changed after approval.';

const label = 'merge:stale-base-detected';
const labelsPath = '/repos/jlapenna/homelab/issues/4201/labels';

function github({
  storedBase = stale,
  mergeBase = tip,
  reason = automaticDismissal,
  moved = false,
  failLabelOnce = false,
  keepStale = false,
  loseWriteResponse = false,
  retargetBeforeWrite = false,
  retargetDuringRestores = [] as string[],
  retargetAfterWrite = false,
  historicalRetarget = false,
  advanceBaseOnWrite = false,
} = {}) {
  let stored = storedBase;
  let currentTip = tip;
  let currentMergeBase = mergeBase;
  let liveBase = 'main';
  const liveHead = moved ? 'd'.repeat(40) : head;
  const retargets: {
    id: string;
    actor: { __typename: string; login: string };
    previousRefName: string;
    currentRefName: string;
  }[] = [];
  const retarget = (target: string, bot = false) => {
    retargets.push({
      id: String(retargets.length + 1),
      previousRefName: liveBase,
      currentRefName: target,
      actor: bot
        ? { __typename: 'Bot', login: 'agent-lcars' }
        : { __typename: 'User', login: 'maintainer' },
    });
    liveBase = target;
  };
  if (historicalRetarget) {
    retarget('release');
    retarget('main');
  }
  const labels: { name: string }[] = [];
  const writes: { method: string; path: string; body?: unknown }[] = [];
  let attempt: StaleApprovalAttempt | undefined;
  const claim = vi.fn(
    async (
      refresh: Omit<StaleApprovalAttempt, 'refreshed' | 'restoreTargets'>,
    ) => {
      if (attempt !== undefined) return false;
      attempt = { ...refresh, refreshed: false, restoreTargets: [] };
      return true;
    },
  );
  const recordRefresh = vi.fn(async (verifiedMergeBase: string) => {
    if (attempt !== undefined) {
      attempt.mergeBase = verifiedMergeBase;
      attempt.refreshed = true;
    }
  });
  const fetchImpl: typeof fetch = async (url, init) => {
    const { pathname: path } = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (path === '/graphql') {
      expect(JSON.parse(String(init?.body)).query).toMatch(/^\s*query\b/u);
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: liveHead,
              baseRefName: liveBase,
              retargets: {
                pageInfo: { hasPreviousPage: false },
                nodes: retargets,
              },
              reviewDecision: 'REVIEW_REQUIRED',
              reviews: {
                nodes: [
                  {
                    databaseId: 123,
                    state: 'DISMISSED',
                    author: {
                      __typename: 'Bot',
                      login: 'agent-lcars-reviewer',
                    },
                    commit: { oid: head },
                  },
                ],
              },
              timelineItems: {
                nodes: [
                  {
                    previousReviewState: 'APPROVED',
                    dismissalMessage: reason,
                    pullRequestCommit: null,
                    review: { databaseId: 123 },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (path.includes('/compare/')) {
      expect(path).toBe(`/repos/${input.repo}/compare/main...${head}`);
      return Response.json({
        base_commit: { sha: currentTip },
        merge_base_commit: { sha: currentMergeBase },
      });
    }
    if (path.endsWith('/pulls/4201')) {
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { base: string };
        const writeIndex = writes.filter(
          (write) => write.method === 'PATCH',
        ).length;
        const isFirstWrite = writeIndex === 0;
        writes.push({ method, path, body });
        if (isFirstWrite && retargetBeforeWrite) retarget('release');
        const newerTarget = retargetDuringRestores[writeIndex - 1];
        if (newerTarget !== undefined) retarget(newerTarget);
        if (body.base !== liveBase) retarget(body.base, true);
        if (isFirstWrite && advanceBaseOnWrite) {
          currentTip = 'e'.repeat(40);
          currentMergeBase = currentTip;
        }
        if (!keepStale) stored = currentTip;
        if (isFirstWrite && retargetAfterWrite) retarget('release');
        if (isFirstWrite && loseWriteResponse)
          throw new Error('GitHub applied the write before connection loss');
      } else if (method !== 'GET') {
        throw new Error(`Unexpected GitHub request ${method} ${path}`);
      }
      return Response.json({
        state: 'open',
        draft: false,
        merged: false,
        base: { ref: liveBase, sha: stored },
        head: { sha: liveHead, repo: { full_name: input.repo } },
        labels,
      });
    }
    if (
      path === `/repos/${input.repo}/labels/${encodeURIComponent(label)}` &&
      method === 'GET'
    ) {
      return Response.json({ name: label });
    }
    if (path === labelsPath && method === 'POST') {
      writes.push({ method, path, body: JSON.parse(String(init?.body)) });
      if (failLabelOnce) {
        failLabelOnce = false;
        return new Response(null, { status: 502 });
      }
      labels.push({ name: label });
      return Response.json(labels);
    }
    if (
      path === `${labelsPath}/${encodeURIComponent(label)}` &&
      method === 'DELETE'
    ) {
      writes.push({ method, path });
      labels.length = 0;
      return Response.json([]);
    }
    throw new Error(`Unexpected GitHub request ${method} ${path}`);
  };
  return {
    deps: {
      tokens: { tokenFor: async () => 'fleet' },
      recordRefresh,
      readAttempt: async () => attempt,
      claim,
      claimRestore: async (previous: readonly string[], target: string) => {
        if (
          attempt === undefined ||
          attempt.restoreTargets.length !== previous.length ||
          attempt.restoreTargets.some((base, index) => base !== previous[index])
        )
          return false;
        attempt.restoreTargets = [...previous, target];
        return true;
      },
      fetchImpl,
    },
    writes,
    liveBase: () => liveBase,
  };
}

describe('recovering an LCARS approval after a stale stored base', () => {
  it('reselects the same base once and records the exact head for incremental review', async () => {
    const { deps, writes } = github();
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(deps.claim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reviewId: 123,
        base: 'main',
        mergeBase: tip,
        previousRetargetId: null,
      }),
    );
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
    expect(writes).toEqual([
      {
        method: 'PATCH',
        path: '/repos/jlapenna/homelab/pulls/4201',
        body: { base: 'main' },
      },
    ]);
  });

  it.each([
    ['an operator dismissal', { reason: 'Please review again' }],
    ['a moved head', { moved: true }],
    ['a stored base that matches the tip', { storedBase: tip }],
    ['a stored base that matches the true merge base', { mergeBase: stale }],
  ] as const)('leaves %s alone', async (_scenario, options) => {
    const { deps, writes } = github(options);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(writes).toEqual([]);
    expect(deps.claim).not.toHaveBeenCalled();
  });

  it('records the verified merge base after the same target advances', async () => {
    const { deps, writes } = github({ advanceBaseOnWrite: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(1);
    expect(deps.recordRefresh).toHaveBeenCalledExactlyOnceWith('e'.repeat(40));
  });

  it('ignores target changes that preceded the reserved refresh', async () => {
    const { deps, writes } = github({ historicalRetarget: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(1);
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
  });

  it('restores a maintainer retarget that the refresh displaced and leaves a fallback label', async () => {
    const { deps, writes, liveBase } = github({ retargetBeforeWrite: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(liveBase()).toBe('release');
    expect(
      writes
        .filter((write) => write.method === 'PATCH')
        .map((write) => write.body),
    ).toEqual([{ base: 'main' }, { base: 'release' }]);
    expect(writes.at(-1)).toEqual({
      method: 'POST',
      path: labelsPath,
      body: { labels: [label] },
    });
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('restores the newest maintainer target when the first compensation displaced it', async () => {
    const { deps, writes, liveBase } = github({
      retargetBeforeWrite: true,
      retargetDuringRestores: ['release-next'],
    });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(liveBase()).toBe('release-next');
    expect(
      writes
        .filter((write) => write.method === 'PATCH')
        .map((write) => write.body),
    ).toEqual([
      { base: 'main' },
      { base: 'release' },
      { base: 'release-next' },
    ]);
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('reports the competing targets when two restores exhaust the budget', async () => {
    const { deps, writes, liveBase } = github({
      retargetBeforeWrite: true,
      retargetDuringRestores: ['release-next', 'release-latest'],
    });
    const logs = vi.spyOn(logger, 'structured');
    try {
      await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
      await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
      expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(
        3,
      );
      expect(liveBase()).toBe('release-next');
      expect(logs).toHaveBeenCalledWith(
        'warn',
        'LCARS stale approval recovery',
        expect.objectContaining({
          outcome: 'retarget-during-refresh',
          currentBase: 'release-next',
          maintainerBase: 'release-latest',
        }),
        { enrich: false },
      );
      expect(deps.recordRefresh).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
  });

  it('preserves a maintainer retarget that wins after the refresh', async () => {
    const { deps, writes, liveBase } = github({ retargetAfterWrite: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(1);
    expect(liveBase()).toBe('release');
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('verifies a successful refresh after losing its response', async () => {
    const { deps, writes } = github({ loseWriteResponse: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(1);
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
  });

  it('retries a transient fallback label failure without repeating the refresh', async () => {
    const { deps, writes } = github({ keepStale: true, failLabelOnce: true });
    await expect(recoverStaleLcarsApproval(deps, input)).rejects.toThrow('502');
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(deps.claim).toHaveBeenCalledOnce();
    expect(writes.filter((write) => write.method === 'PATCH')).toHaveLength(1);
    expect(writes.at(-1)).toEqual({
      method: 'POST',
      path: labelsPath,
      body: { labels: [label] },
    });
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });
});
