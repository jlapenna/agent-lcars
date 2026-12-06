// @vitest-environment node

import {
  decidedRun,
  isRefusal,
  MemoryStore,
  Orchestrator,
  type Run,
} from '@agent-lcars/orchestrator';
import { anchorOwnerSchema } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { readAnchorOwner } from './anchor-owner';
import type { CliSession } from './cli-sessions';
import type { PullRequestReviewState } from './pr-remediation';
import { PrRemediationGraphqlError } from './pr-remediation-observability';

// Matches vitest-setup.ts's default AGENT_LCARS_CONTROL_PLANE_REPOSITORIES.
const REPO = 'jlapenna/agent-lcars';
const NOW = '2026-10-27T12:00:00.000Z';
const ANCHOR = { repo: REPO, issue: 42 };

function fixture(cliSessions: CliSession[] = []) {
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, { now: () => NOW });
  const context = {
    runtime: { store },
    now: () => new Date(NOW),
    sessionsFor: async () => [],
    cliSessions: async () => ({ sessions: cliSessions, warnings: [] }),
  };
  return { store, orchestrator, context };
}

/** Admits `ANCHOR` and settles its first run with `summary`. */
async function settled(
  orchestrator: Orchestrator,
  summary: 'park' | 'pull-request',
): Promise<Run> {
  const outcome = await orchestrator.request({
    taskId: ANCHOR,
    requestId: 'first',
    pipeline: 'claude',
    work: {
      origin: { principal: 'github:jlapenna', channel: 'github' },
      spec: {
        title: 'Fix the widget',
        description: 'A GitHub-anchored item.',
        pipeline: 'claude',
        target: { repo: REPO },
      },
    },
  });
  if (isRefusal(outcome)) throw new Error(outcome.reason);
  const run = decidedRun(outcome);
  await orchestrator.confirmDispatch(run.runId);
  const reported = await orchestrator.report(run.runId, { ok: true, summary });
  if (isRefusal(reported)) throw new Error(reported.reason);
  return run;
}

/** The PR the run opened has not merged: the binding stays `waiting` on
 *  both the task and the run, exactly as `reportResult` leaves it. */
async function bindWaitingDelivery(store: MemoryStore, run: Run) {
  const versioned = await store.readTask(ANCHOR);
  if (versioned === undefined) throw new Error('task missing');
  const delivery = {
    runId: run.runId,
    repo: REPO,
    number: 43,
    baseRef: 'main',
    head: '0'.repeat(40),
    state: 'waiting' as const,
    observedAt: NOW,
  };
  await store.apply({
    expectedRevision: versioned.revision,
    decision: {
      task: { ...versioned.task, delivery },
      run: { ...(await store.readRun(run.runId))!, delivery },
      outbox: [],
    },
  });
}

function cliSession(over: Partial<CliSession> = {}): CliSession {
  return {
    sessionId: 'cli-1',
    liveness: 'live',
    agent: 'claude-code',
    repo: { owner: 'jlapenna', name: 'agent-lcars' },
    branch: 'fix-widget-42',
    turns: 1,
    totalTokens: 100,
    startedAt: NOW,
    lastActivityAt: NOW,
    ...over,
  };
}

describe('readAnchorOwner', () => {
  it('reports no owner for an anchor with no task and no matching session', async () => {
    const { context } = fixture([cliSession({ branch: 'other-99' })]);
    const owner = await readAnchorOwner(context, ANCHOR);
    expect(owner).toMatchObject({ verdict: 'none', cliSessions: [] });
    expect(owner).not.toHaveProperty('task');
  });

  it('names the fleet while a settled run is still waiting on its PR', async () => {
    const { store, orchestrator, context } = fixture([cliSession()]);
    const run = await settled(orchestrator, 'pull-request');
    await bindWaitingDelivery(store, run);

    const owner = await readAnchorOwner(context, ANCHOR);
    expect(owner.verdict).toBe('fleet-run');
    expect(owner.task).toMatchObject({ state: 'running', runCount: 1 });
    expect(owner.task).not.toHaveProperty('activeRunId');
    expect(owner.task?.run?.runId).toBe(run.runId);
    // The live interactive session is still reported as evidence.
    expect(owner.cliSessions.map((s) => s.sessionId)).toEqual(['cli-1']);
  });

  it('does not name the fleet for a parked run whose binding is still waiting', async () => {
    const { store, orchestrator, context } = fixture([cliSession()]);
    const run = await settled(orchestrator, 'park');
    await bindWaitingDelivery(store, run);

    const owner = await readAnchorOwner(context, ANCHOR);
    expect(owner.task?.state).toBe('parked');
    expect(owner.verdict).toBe('interactive-session');
  });

  it('reports a parked item with no binding and no session as owned by nobody', async () => {
    const { orchestrator, context } = fixture();
    await settled(orchestrator, 'park');
    const owner = await readAnchorOwner(context, ANCHOR);
    expect(owner.task?.state).toBe('parked');
    expect(owner.verdict).toBe('none');
  });

  it('names the fleet while a run is live, over an interactive session', async () => {
    const { orchestrator, context } = fixture([cliSession()]);
    const outcome = await orchestrator.request({
      taskId: ANCHOR,
      requestId: 'first',
      pipeline: 'claude',
      work: {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec: {
          title: 'Fix the widget',
          description: 'A GitHub-anchored item.',
          pipeline: 'claude',
          target: { repo: REPO },
        },
      },
    });
    if (isRefusal(outcome)) throw new Error(outcome.reason);
    const owner = await readAnchorOwner(context, ANCHOR);
    expect(owner.verdict).toBe('fleet-run');
    expect(owner.task?.activeRunId).toBe(decidedRun(outcome).runId);
  });

  // #3706: `rereviewed` and an empty reviews array were both true at once;
  // the owner answer reports the review objects GitHub actually holds.
  describe('pull-request review state', () => {
    const STATE: PullRequestReviewState = {
      head: '7'.repeat(40),
      state: 'OPEN',
      reviewDecision: 'REVIEW_REQUIRED',
      lcarsVerdict: 'none',
      approvedBy: [],
      complete: true,
    };
    function withReviews(
      read: (anchor: typeof ANCHOR) => Promise<PullRequestReviewState | null>,
    ) {
      const f = fixture();
      return {
        ...f,
        context: {
          ...f.context,
          runtime: { store: f.store, readPullRequestReviewState: read },
        },
      };
    }

    it('reports the head review state beside the unchanged verdict', async () => {
      const { context } = withReviews(async () => STATE);
      const owner = await readAnchorOwner(context, ANCHOR);
      expect(owner.pullRequest).toEqual(STATE);
      expect(owner.verdict).toBe('none');
      expect(owner.warnings).toEqual([]);
    });

    // #3906: the session that wrote the PR runs in another checkout, so its
    // telemetry names neither the PR nor its branch.
    it('names the session the pull request says wrote it', async () => {
      const authorship = {
        repo: REPO,
        number: 42,
        commits: ['7'.repeat(40)],
        claudeSessions: ['session_01AUTHOR'],
      };
      const author = cliSession({
        sessionId: 'author',
        host: 'workstation',
        title: 'Unrelated homelab work',
        status: 'editing',
        branch: 'main',
        repo: { owner: 'jlapenna', name: 'homelab' },
        pr: { number: 42, url: `https://github.com/${REPO}/pull/42` },
      });
      const { context } = withReviews(async () => ({ ...STATE, authorship }));
      const pullRequestAuthors = vi.fn(async () => ({
        sessions: [author],
        warnings: [] as string[],
      }));
      const owner = await readAnchorOwner(
        { ...context, pullRequestAuthors },
        ANCHOR,
      );
      expect(pullRequestAuthors).toHaveBeenCalledWith(authorship);
      expect(owner).toMatchObject({
        verdict: 'interactive-session',
        complete: true,
        cliSessions: [{ sessionId: 'author', pr: { number: 42 } }],
      });
      expect(owner.pullRequest).toEqual(STATE);
      expect(anchorOwnerSchema.safeParse(owner).success).toBe(true);
      // The author runs in another repository: its details stay out.
      expect(owner.cliSessions[0]).not.toHaveProperty('host');
      expect(owner.cliSessions[0]).not.toHaveProperty('branch');
      expect(owner.cliSessions[0]).not.toHaveProperty('title');
      expect(owner.cliSessions[0]).not.toHaveProperty('status');

      const ended = await readAnchorOwner(
        {
          ...context,
          pullRequestAuthors: async () => ({
            sessions: [{ ...author, liveness: 'ended' as const }],
            warnings: [],
          }),
        },
        ANCHOR,
      );
      expect(ended.verdict).toBe('none');

      const unread = await readAnchorOwner(
        {
          ...context,
          pullRequestAuthors: async () => ({
            sessions: [],
            warnings: [
              'CLI sessions unavailable (agent-telemetry store failed).',
            ],
          }),
        },
        ANCHOR,
      );
      expect(unread).toMatchObject({ verdict: 'none', complete: false });
    });

    it('reports only the contract fields when the reader returns more', async () => {
      // `fork` (#3728) is for intake; the owner output schema is strict.
      const { context } = withReviews(async () => ({ ...STATE, fork: false }));
      const owner = await readAnchorOwner(context, ANCHOR);
      expect(owner.pullRequest).toEqual(STATE);
      expect(anchorOwnerSchema.safeParse(owner).success).toBe(true);
    });

    it('omits it for an issue, whether the projection or GitHub says so', async () => {
      const issue = withReviews(async () => {
        throw new PrRemediationGraphqlError(['NOT_FOUND']);
      });
      expect(
        (await readAnchorOwner(issue.context, ANCHOR)).pullRequest,
      ).toBeUndefined();
      expect((await readAnchorOwner(issue.context, ANCHOR)).warnings).toEqual(
        [],
      );
      const none = withReviews(async () => null);
      expect(
        (await readAnchorOwner(none.context, ANCHOR)).pullRequest,
      ).toBeUndefined();
    });

    it('turns a failed read into a warning and marks ownership incomplete', async () => {
      const { orchestrator, context } = withReviews(async () => {
        throw new Error('PR remediation GraphQL read failed (502)');
      });
      await settled(orchestrator, 'park');
      const owner = await readAnchorOwner(context, ANCHOR);
      expect(owner.task?.state).toBe('parked');
      expect(owner.pullRequest).toBeUndefined();
      expect(owner.complete).toBe(false);
      expect(owner.warnings).toEqual([
        'pull request review state unavailable: PR remediation GraphQL read failed (502)',
      ]);
    });
  });
});
