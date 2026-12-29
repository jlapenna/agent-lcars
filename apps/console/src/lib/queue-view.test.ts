import { describe, expect, it } from 'vitest';

import type { ActionItem } from './action-items';
import type { AgentActivity, AgentRun } from './agent-activity';
import { buildQueueView } from './queue-view';

const repo = { owner: 'example', name: 'console' };

function item(
  number: number,
  actionTypes: ActionItem['actionTypes'],
): ActionItem {
  return {
    kind: 'issue',
    repo,
    number,
    title: `Item ${number}`,
    url: `https://github.com/example/console/issues/${number}`,
    updatedAt: '2026-07-31T00:00:00Z',
    actionTypes,
    labels: [],
    assigneeLogins: [],
  };
}

function liveRun(issueNumber: number): AgentRun {
  return {
    id: issueNumber,
    repo,
    pipeline: 'claude',
    status: 'running',
    event: 'issues',
    url: `https://github.com/example/console/actions/runs/${issueNumber}`,
    displayTitle: `#${issueNumber}: Item ${issueNumber}`,
    issueNumber,
    createdAt: '2026-07-31T00:00:00Z',
    updatedAt: '2026-07-31T00:00:00Z',
    elapsedSeconds: 10,
  };
}

function activity(liveRuns: AgentRun[] = []): AgentActivity {
  return { liveRuns, recentRuns: [], warnings: [] };
}

function terminalRun(
  issueNumber: number,
  conclusion: NonNullable<AgentRun['conclusion']>,
  updatedAt: string,
): AgentRun {
  return {
    ...liveRun(issueNumber),
    id: `run-${issueNumber}-${conclusion}-${updatedAt}`,
    status: 'completed',
    conclusion,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('buildQueueView', () => {
  it('keeps the Inbox and Bridge ownership buckets mutually exclusive', () => {
    const view = buildQueueView(
      [
        item(1, ['needs-human']),
        item(2, ['post-deploy-action']),
        item(3, []),
        item(4, ['ready-for-agent']),
      ],
      activity(),
      new Map(),
    );

    expect(view.yourQueue.map(({ number }) => number)).toEqual([1, 4]);
    expect(view.waitingOnDeploy.map(({ number }) => number)).toEqual([2]);
    expect(view.rest.map(({ number }) => number)).toEqual([3]);
  });

  it('keeps blocked-only work out of the Inbox and in its own bucket', () => {
    const view = buildQueueView(
      [
        item(1, ['blocked']),
        item(2, ['blocked', 'needs-human']),
        item(3, ['blocked', 'post-deploy-action']),
      ],
      activity(),
      new Map(),
    );

    // Nothing for the maintainer to decide on a purely blocked item, so it
    // is not a decision; a blocked item that also needs a human still is.
    expect(view.yourQueue.map(({ number }) => number)).toEqual([2]);
    expect(view.blocked.map(({ number }) => number)).toEqual([1, 3]);
    expect(view.waitingOnDeploy).toEqual([]);
    expect(view.rest).toEqual([]);
  });

  it('defers dated human hand-backs until the instant without hiding independent failures', () => {
    const at = '2026-12-01T00:00:00.000Z';
    const deferred = { ...item(1, ['needs-human']), observeUntil: at };
    const inputs = [
      deferred,
      { ...item(2, ['needs-human', 'run-failed']), observeUntil: at },
      { ...item(3, ['needs-human']), observeUntil: 'invalid' },
    ];
    const before = buildQueueView(
      inputs,
      activity(),
      new Map(),
      Date.parse(at) - 1,
    );
    expect(before.yourQueue.map(({ number }) => number)).toEqual([2, 3]);
    expect(before.rest).toEqual([deferred]);
    expect(before.items).toEqual(inputs);
    const due = buildQueueView(inputs, activity(), new Map(), Date.parse(at));
    expect(due.yourQueue.map(({ number }) => number)).toEqual([1, 2, 3]);
    expect(due.rest).toEqual([]);
    expect(due.yourQueue[0]?.decisionSince).toBe(at);
    expect(due.yourQueue[1]?.decisionSince).toBeUndefined();
    expect(due.yourQueue[2]?.decisionSince).toBeUndefined();
    const newer = '2026-12-02T00:00:00.000Z';
    const updated = buildQueueView(
      [{ ...deferred, decisionSince: newer }],
      activity(),
      new Map(),
      Date.parse(newer),
    );
    expect(updated.yourQueue[0]?.decisionSince).toBe(newer);
  });

  it('removes items with a live agent run from every idle-work surface', () => {
    const view = buildQueueView(
      [item(1, ['needs-human'])],
      activity([liveRun(1)]),
      new Map(),
    );

    expect(view.liveRunByItemKey.size).toBe(1);
    expect(view.yourQueue).toEqual([]);
    expect(view.waitingOnDeploy).toEqual([]);
    expect(view.blocked).toEqual([]);
    expect(view.rest).toEqual([]);
  });

  it('does not retain run-failed after a newer successful retry for the same anchor', () => {
    const view = buildQueueView(
      [item(1, ['ready-for-agent'])],
      {
        ...activity(),
        recentRuns: [
          terminalRun(1, 'failure', '2026-07-31T00:00:00.000Z'),
          terminalRun(1, 'success', '2026-07-31T01:00:00.000Z'),
        ],
      },
      new Map(),
    );

    expect(view.items[0]?.actionTypes).toEqual(['ready-for-agent']);
  });

  it('keeps an older silent error available for previews without making it a parked question', () => {
    const older = terminalRun(1, 'success', '2026-07-31T00:00:00Z');
    const latest = terminalRun(1, 'success', '2026-07-31T01:00:00Z');
    const sessions = new Map([[older.id, { turns: 0 }]]);
    const view = buildQueueView(
      [item(1, ['needs-human'])],
      { ...activity(), recentRuns: [latest, older] },
      sessions as Parameters<typeof buildQueueView>[2],
    );
    expect(view.items[0]?.diagnosticRunId).toBe(older.id);
    expect(view.items[0]?.decisionRunId).toBeUndefined();
  });

  it('times a decision the run queued from when the run ended', () => {
    const view = buildQueueView(
      [item(1, []), item(2, ['review-requested'])],
      {
        ...activity(),
        recentRuns: [
          terminalRun(1, 'failure', '2026-07-31T05:00:00.000Z'),
          terminalRun(2, 'failure', '2026-07-31T05:00:00.000Z'),
        ],
      },
      new Map(),
    );

    // Untouched on GitHub since midnight, queued by a 05:00 failure.
    expect(view.yourQueue[0]?.decisionSince).toBe('2026-07-31T05:00:00.000Z');
    // Its own review request already queued it; the anchor time stands.
    expect(view.yourQueue[1]?.actionTypes).toEqual([
      'review-requested',
      'run-failed',
    ]);
    expect(view.yourQueue[1]?.decisionSince).toBeUndefined();
  });
});
