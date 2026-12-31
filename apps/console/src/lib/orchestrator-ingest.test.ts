import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withConsoleReplyMarker } from './console-reply-marker';
import { type IngestResult, interpretDelivery } from './orchestrator-ingest';

// No env vars are set in this test environment, so `controlPlaneRepository()`
// falls back to this deployment's default -- see deployment.ts/.test.ts.
const REPO = 'jlapenna/agent-lcars';
const OTHER_REPO = 'someone-else/other-repo';
const DELIVERY_ID = '4ed2d2a6-7530-11f0-9f9d-8f1bc3e88820';

function issuesLabeledPayload(overrides: Record<string, unknown> = {}) {
  const label = (overrides['label'] ?? { name: 'agent:claude' }) as {
    name: string;
  };
  const issue = overrides['issue'] as Record<string, unknown> | undefined;
  return {
    action: 'labeled',
    repository: { full_name: REPO },
    issue: {
      state: 'open',
      number: 42,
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

function pullRequestLabeledPayload(overrides: Record<string, unknown> = {}) {
  const label = (overrides['label'] ?? { name: 'agent:codex' }) as {
    name: string;
  };
  const pullRequest = overrides['pull_request'] as
    Record<string, unknown> | undefined;
  return {
    action: 'labeled',
    repository: { full_name: REPO },
    pull_request: {
      state: 'open',
      number: 7,
      title: 'Pull request title',
      body: 'Pull request body',
      labels: [label],
    },
    label: { name: 'agent:codex' },
    sender: { login: 'jlapenna' },
    ...overrides,
    ...(pullRequest === undefined
      ? {}
      : { pull_request: { labels: [label], ...pullRequest } }),
  };
}

function issueCommentPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'created',
    repository: { full_name: REPO },
    issue: {
      state: 'open',
      number: 9,
      title: 'Issue title',
      body: 'Issue body',
    },
    comment: {
      body: '@claude please take a look',
      author_association: 'OWNER',
    },
    sender: { login: 'jlapenna' },
    ...overrides,
  };
}

// A complete GitHub-sized body (65,536 characters, GitHub's own limit). The
// retired 16,384-character cap cut it; the Work byte budget keeps it whole.
const GITHUB_MAX_BODY = 'x'.repeat(65_536);

describe('interpretDelivery', () => {
  it.each([
    ['issues', 'agent', 'agent:claude', 'agent:codex'],
    ['issues', 'agent', 'agent:codex', 'agent:planner'],
    ['issues', 'agent', 'agent:planner', 'agent:other'],
    ['pull_request', 'agent', 'agent:claude', 'agent:opencode'],
    ['pull_request', 'review', 'review:codex', 'review:opencode'],
  ])(
    'rejects all orders and triggers of conflicting %s %s choices',
    (event, namespace, left, right) => {
      for (const labels of [
        [left, right],
        [right, left],
      ]) {
        for (const trigger of [left, right]) {
          const key = event === 'issues' ? 'issue' : 'pull_request';
          const payload = {
            action: 'labeled',
            repository: { full_name: REPO },
            [key]: {
              state: 'open',
              number: 42,
              title: 'Conflicting labels',
              labels: [...labels, 'type:bug', 'agent-option:cross-repo'].map(
                (name) => ({ name }),
              ),
            },
            label: { name: trigger },
            sender: { login: 'jlapenna' },
          };
          const result = interpretDelivery({
            event,
            deliveryId: DELIVERY_ID,
            payload,
          });
          expect(result).toMatchObject({
            kind: 'conflict',
            reason: 'routing-label-conflict',
            namespace,
            labels: [...labels].sort(),
          });
          expect(
            interpretDelivery({ event, deliveryId: DELIVERY_ID, payload }),
          ).toEqual(result);
        }
      }
    },
  );

  it('ignores a custom issue profile on a pull request even alongside a coding label', () => {
    const profile = { name: 'agent:planner' };
    const coding = { name: 'agent:codex' };
    const request = (label: { name: string }) =>
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: pullRequestLabeledPayload({
          label,
          pull_request: {
            ...pullRequestLabeledPayload().pull_request,
            labels: [profile, coding],
          },
        }),
      });
    expect(request(profile)).toEqual({
      kind: 'ignore',
      reason: 'no-trigger-label',
    });
    expect(request(coding)).toMatchObject({
      kind: 'request',
      pipeline: 'codex',
    });
  });

  it.each([
    ['agent:claude', 'claude', 'implement'],
    ['review:codex', 'codex', 'review'],
  ])(
    'allows one implement plus one review choice for %s without merging namespaces',
    (trigger, pipeline, mode) => {
      const result = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: pullRequestLabeledPayload({
          label: { name: trigger },
          pull_request: {
            state: 'open',
            number: 7,
            title: 'Independent choices',
            labels: [{ name: 'agent:claude' }, { name: 'review:codex' }],
          },
        }),
      });
      expect(result).toMatchObject({
        kind: 'request',
        pipeline,
        params: { mode },
      });
    },
  );

  it.each([
    [
      'agent:claude',
      ['agent:claude', 'review:codex', 'review:opencode'],
      'implement',
    ],
    [
      'review:codex',
      ['review:codex', 'agent:claude', 'agent:opencode'],
      'review',
    ],
  ])(
    'does not let a conflict in the other namespace block %s',
    (trigger, labels, mode) => {
      expect(
        interpretDelivery({
          event: 'pull_request',
          deliveryId: DELIVERY_ID,
          payload: pullRequestLabeledPayload({
            label: { name: trigger },
            pull_request: {
              state: 'open',
              number: 7,
              title: 'Independent choices',
              labels: (labels as string[]).map((name) => ({ name })),
            },
          }),
        }),
      ).toMatchObject({ kind: 'request', params: { mode } });
    },
  );

  it.each([
    [undefined, 'routing-labels-unavailable'],
    [[], 'routing-label-snapshot-mismatch'],
    [[{ name: 'agent:codex' }], 'routing-label-snapshot-mismatch'],
  ])(
    'fails closed on missing or inconsistent full label evidence %s',
    (labels, reason) => {
      expect(
        interpretDelivery({
          event: 'issues',
          deliveryId: DELIVERY_ID,
          payload: issuesLabeledPayload({
            issue: {
              state: 'open',
              number: 42,
              title: 'Incomplete evidence',
              labels,
            },
          }),
        }),
      ).toMatchObject({ kind: 'conflict', reason });
    },
  );

  it('uses canonical choices without treating duplicate labels, options, or inherited object keys as pipelines', () => {
    expect(
      interpretDelivery({
        event: 'issues',
        deliveryId: DELIVERY_ID,
        payload: issuesLabeledPayload({
          issue: {
            state: 'open',
            number: 42,
            title: 'One choice',
            labels: [
              { name: 'agent:claude' },
              { name: 'agent:claude' },
              { name: 'agent-option:cross-repo' },
            ],
          },
        }),
      }),
    ).toMatchObject({
      kind: 'request',
      pipeline: 'claude',
      params: { crossRepo: 'true' },
    });
    expect(
      interpretDelivery({
        event: 'issues',
        deliveryId: DELIVERY_ID,
        payload: issuesLabeledPayload({ label: { name: 'constructor' } }),
      }),
    ).toEqual({ kind: 'ignore', reason: 'no-trigger-label' });
  });

  it('retains explicit tagged follow-up requests on closed GitHub anchors', () => {
    const result = interpretDelivery({
      event: 'issue_comment',
      deliveryId: DELIVERY_ID,
      payload: issueCommentPayload({
        issue: { number: 9, title: 'Delivered', state: 'closed' },
      }),
    });
    expect(result).toMatchObject({
      kind: 'request',
      params: { mode: 'reply' },
    });
  });

  it.each(['agent:claude', 'agent:codex', 'agent:opencode', 'review:codex'])(
    'does not dispatch %s on a closed or merged anchor',
    (label) => {
      for (const event of ['issues', 'pull_request']) {
        const key = event === 'issues' ? 'issue' : 'pull_request';
        const payload = {
          action: 'labeled',
          repository: { full_name: REPO },
          [key]: {
            number: 42,
            title: 'Already done',
            state: 'closed',
            merged: true,
          },
          label: { name: label },
          sender: { login: 'jlapenna' },
        };
        expect(
          interpretDelivery({ event, deliveryId: DELIVERY_ID, payload }),
        ).toEqual({ kind: 'ignore', reason: 'anchor-closed' });
      }
    },
  );

  it.each([undefined, 'unknown'])(
    'fails closed on missing/invalid label lifecycle %s',
    (state) => {
      for (const event of ['issues', 'pull_request']) {
        const key = event === 'issues' ? 'issue' : 'pull_request';
        const payload = {
          action: 'labeled',
          repository: { full_name: REPO },
          [key]: { number: 42, title: 'Missing lifecycle', state },
          label: { name: 'agent:codex' },
          sender: { login: 'jlapenna' },
        };
        expect(
          interpretDelivery({ event, deliveryId: DELIVERY_ID, payload }),
        ).toEqual({ kind: 'ignore', reason: 'malformed-payload' });
      }
    },
  );

  const cases: Array<{
    name: string;
    event: string;
    payload: unknown;
    expected: IngestResult;
  }> = [
    {
      name: 'issues labeled agent:claude -> implement/claude',
      event: 'issues',
      payload: issuesLabeledPayload(),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 42 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
      },
    },
    {
      name: 'issues labeled agent:codex -> implement/codex',
      event: 'issues',
      payload: issuesLabeledPayload({ label: { name: 'agent:codex' } }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 42 },
        requestId: DELIVERY_ID,
        pipeline: 'codex',
        params: { mode: 'implement' },
      },
    },
    {
      name: 'issues labeled agent:opencode -> implement/opencode',
      event: 'issues',
      payload: issuesLabeledPayload({ label: { name: 'agent:opencode' } }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 42 },
        requestId: DELIVERY_ID,
        pipeline: 'opencode',
        params: { mode: 'implement' },
      },
    },
    {
      name: 'issues labeled with a title/body/sender derives work',
      event: 'issues',
      payload: issuesLabeledPayload({
        issue: {
          state: 'open',
          number: 42,
          title: 'Fix the thing',
          body: 'Please fix it.',
        },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 42 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Fix the thing',
            description: 'Please fix it.',
            pipeline: 'claude',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      name: 'issues labeled without a sender are malformed',
      event: 'issues',
      payload: issuesLabeledPayload({
        issue: {
          state: 'open',
          number: 42,
          title: 'Fix the thing',
          body: null,
        },
        sender: undefined,
      }),
      expected: { kind: 'ignore', reason: 'malformed-payload' },
    },
    {
      name: 'issues labeled with a GitHub-maximum body keeps the work description whole',
      event: 'issues',
      payload: issuesLabeledPayload({
        issue: {
          state: 'open',
          number: 42,
          title: 'Fix the thing',
          body: GITHUB_MAX_BODY,
        },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 42 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Fix the thing',
            description: GITHUB_MAX_BODY,
            pipeline: 'claude',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      // Proves Task 2's derivation covers Quick Tasks for free: the issue
      // Quick Tasks create already carries both QUICK_TASK_LABEL and the
      // pipeline label at creation time (see backend-actions.ts's
      // createQuickTaskOnce), but this webhook's `label` field is always
      // just the one label that triggered this delivery -- identical in
      // shape to any other labeled issue, so no Quick-Task-specific
      // handling is needed here.
      name: 'a Quick Task issue (intake:quick-task + agent:claude labels) derives work like any other labeled issue',
      event: 'issues',
      payload: issuesLabeledPayload({
        issue: {
          state: 'open',
          number: 55,
          title: 'Quick task: fix the thing',
          body: 'Please fix it.\n\n<!-- agent-lcars:quick-task-request:v1 ... -->',
        },
        label: { name: 'agent:claude' },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 55 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Quick task: fix the thing',
            description:
              'Please fix it.\n\n<!-- agent-lcars:quick-task-request:v1 ... -->',
            pipeline: 'claude',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      name: 'pull_request labeled agent:claude -> implement/claude',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({ label: { name: 'agent:claude' } }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
      },
    },
    {
      name: 'pull_request labeled review:claude -> review/claude',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({ label: { name: 'review:claude' } }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'review' },
      },
    },
    {
      name: 'pull_request labeled review:codex -> review/codex',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({ label: { name: 'review:codex' } }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'codex',
        params: { mode: 'review' },
      },
    },
    {
      name: 'pull_request labeled review:opencode -> review/opencode',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({
        label: { name: 'review:opencode' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'opencode',
        params: { mode: 'review' },
      },
    },
    {
      name: 'pull_request labeled agent:claude with a title/body/sender derives work',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({
        pull_request: {
          state: 'open',
          number: 7,
          title: 'Add the feature',
          body: 'Adds it.',
        },
        label: { name: 'agent:claude' },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'implement' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Add the feature',
            description: 'Adds it.',
            pipeline: 'claude',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      name: 'pull_request labeled review:codex with a title/body/sender derives work',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({
        pull_request: {
          state: 'open',
          number: 7,
          title: 'Add the feature',
          body: 'Adds it.',
        },
        label: { name: 'review:codex' },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 7 },
        requestId: DELIVERY_ID,
        pipeline: 'codex',
        params: { mode: 'review' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Add the feature',
            description: 'Adds it.',
            pipeline: 'codex',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      name: '@claude comment from OWNER -> reply/claude',
      event: 'issue_comment',
      payload: issueCommentPayload(),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'reply', reply: '@claude please take a look' },
      },
    },
    {
      name: 'issue_comment reply derives work from the issue being replied to, not the comment',
      event: 'issue_comment',
      payload: issueCommentPayload({
        issue: {
          state: 'open',
          number: 9,
          title: 'Question about X',
          body: 'Some context.',
        },
        sender: { login: 'jlapenna' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'reply', reply: '@claude please take a look' },
        work: {
          origin: { principal: 'github:jlapenna', channel: 'github' },
          spec: {
            title: 'Question about X',
            description: 'Some context.',
            pipeline: 'claude',
            target: { repo: REPO },
          },
        },
      },
    },
    {
      name: '/codex comment from MEMBER -> reply/codex',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: '/codex fix this please',
          author_association: 'MEMBER',
        },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'codex',
        params: { mode: 'reply', reply: '/codex fix this please' },
      },
    },
    {
      name: '/oc comment -> reply/opencode',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: { body: '/oc take a look', author_association: 'OWNER' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'opencode',
        params: { mode: 'reply', reply: '/oc take a look' },
      },
    },
    {
      name: '/opencode comment -> reply/opencode',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: { body: '/opencode take a look', author_association: 'OWNER' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'opencode',
        params: { mode: 'reply', reply: '/opencode take a look' },
      },
    },
    {
      name: '@agent comment -> reply/claude (default pipeline)',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: { body: '@agent please help', author_association: 'MEMBER' },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: { mode: 'reply', reply: '@agent please help' },
      },
    },
    {
      name: '@agent on a later prose line -> reply/claude',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'This is working: https://example.test/image\n\n@agent',
          author_association: 'OWNER',
        },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: {
          mode: 'reply',
          reply: 'This is working: https://example.test/image\n\n@agent',
        },
      },
    },
    {
      name: 'wrong repository -> ignore',
      event: 'issues',
      payload: issuesLabeledPayload({ repository: { full_name: OTHER_REPO } }),
      expected: { kind: 'ignore', reason: 'wrong-repo' },
    },
    {
      name: 'wrong repository on pull_request -> ignore',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({
        repository: { full_name: OTHER_REPO },
      }),
      expected: { kind: 'ignore', reason: 'wrong-repo' },
    },
    {
      name: 'issues opened (not labeled) -> ignore',
      event: 'issues',
      payload: issuesLabeledPayload({ action: 'opened' }),
      expected: { kind: 'ignore', reason: 'unhandled-action' },
    },
    {
      name: 'pull_request opened (not labeled) -> ignore',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({ action: 'opened' }),
      expected: { kind: 'ignore', reason: 'unhandled-action' },
    },
    {
      name: 'issues labeled with a non-agent label -> ignore',
      event: 'issues',
      payload: issuesLabeledPayload({ label: { name: 'bug' } }),
      expected: { kind: 'ignore', reason: 'no-trigger-label' },
    },
    {
      name: 'pull_request labeled with a non-agent, non-review label -> ignore',
      event: 'pull_request',
      payload: pullRequestLabeledPayload({ label: { name: 'bug' } }),
      expected: { kind: 'ignore', reason: 'no-trigger-label' },
    },
    {
      name: 'issue_comment created but not a trigger command -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'just a regular comment',
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: '@claude mid-sentence -> reply/claude',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'hey @claude can you help with this',
          author_association: 'OWNER',
        },
      }),
      expected: {
        kind: 'request',
        taskId: { repo: REPO, issue: 9 },
        requestId: DELIVERY_ID,
        pipeline: 'claude',
        params: {
          mode: 'reply',
          reply: 'hey @claude can you help with this',
        },
      },
    },
    {
      name: 'mentions inside quotes and code -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: [
            '> @agent please retry',
            '',
            'Type `@claude` to dispatch.',
            '',
            '```text',
            '@agent',
            '```',
          ].join('\n'),
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: 'mention inside a multiline inline-code span -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: ['``example', '@agent', 'still code``'].join('\n'),
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: 'fence with an info-string-like line does not close -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: ['```', '```text', '@agent', '```'].join('\n'),
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: 'longer usernames and URL paths do not count as mentions',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'Ask @agent-lcars-bot or visit https://example.test/@agent',
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: 'slash command mid-sentence -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'please use /codex for this',
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'no-reply-command' },
    },
    {
      name: 'trusted reply command past the runner byte budget -> reply-too-large',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          // Within GitHub's 65,536-character limit, past the byte budget.
          body: `@claude ${'漢'.repeat(50_000)}`,
          author_association: 'OWNER',
        },
      }),
      expected: { kind: 'ignore', reason: 'reply-too-large' },
    },
    {
      name: 'reply mention from a MEMBER bot -> untrusted-author',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: 'please retry @agent',
          author_association: 'MEMBER',
          user: { type: 'Bot' },
        },
      }),
      expected: { kind: 'ignore', reason: 'untrusted-author' },
    },
    {
      name: 'reply command from NONE association -> untrusted-author',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: { body: '@claude please help', author_association: 'NONE' },
      }),
      expected: { kind: 'ignore', reason: 'untrusted-author' },
    },
    {
      name: 'reply command from CONTRIBUTOR association -> untrusted-author',
      event: 'issue_comment',
      payload: issueCommentPayload({
        comment: {
          body: '@claude please help',
          author_association: 'CONTRIBUTOR',
        },
      }),
      expected: { kind: 'ignore', reason: 'untrusted-author' },
    },
    {
      name: 'issue_comment not created (e.g. edited) -> ignore',
      event: 'issue_comment',
      payload: issueCommentPayload({ action: 'edited' }),
      expected: { kind: 'ignore', reason: 'unhandled-action' },
    },
    {
      name: 'malformed payload (missing repository) -> ignore, no throw',
      event: 'issues',
      payload: { action: 'labeled', issue: { state: 'open', number: 1 } },
      expected: { kind: 'ignore', reason: 'malformed-payload' },
    },
    {
      name: 'malformed payload (not an object) -> ignore, no throw',
      event: 'issue_comment',
      payload: 'not an object',
      expected: { kind: 'ignore', reason: 'malformed-payload' },
    },
    {
      name: 'malformed payload (null) -> ignore, no throw',
      event: 'pull_request',
      payload: null,
      expected: { kind: 'ignore', reason: 'malformed-payload' },
    },
    {
      name: 'ping event -> ignore',
      event: 'ping',
      payload: { zen: 'Approachable is better than simple.' },
      expected: { kind: 'ignore', reason: 'unhandled-event' },
    },
  ];

  it.each(cases)('$name', ({ event, payload, expected }) => {
    const result = interpretDelivery({
      event,
      deliveryId: DELIVERY_ID,
      payload,
    });
    expect(result).toMatchObject(expected);
    if (expected.kind !== 'request') return;
    expect(result.kind).toBe('request');
    if (result.kind !== 'request') throw new Error('expected admission');
    expect(result.work.spec).toMatchObject({
      pipeline: result.pipeline,
      target: { repo: result.taskId.repo },
    });
  });

  it('exposes a terminal Quick Task marker as a first-delivery binding', () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    const result = interpretDelivery({
      event: 'issues',
      deliveryId: DELIVERY_ID,
      payload: issuesLabeledPayload({
        issue: {
          state: 'open',
          number: 55,
          title: 'Quick task: fix the thing',
          body:
            'Please fix it.\n\n<!-- agent-lcars:quick-task-request:v1 ' +
            `id=${requestId} digest=${'a'.repeat(64)} -->`,
        },
      }),
    });

    expect(result).toMatchObject({
      kind: 'request',
      requestId: DELIVERY_ID,
      requestBinding: {
        bindingKey: `console-quick-task:${requestId}`,
        canonicalRequestId: `console-quick-task:${requestId}`,
      },
    });
  });

  it('tolerates unrecognized extra fields on an otherwise valid payload', () => {
    const result = interpretDelivery({
      event: 'issues',
      deliveryId: DELIVERY_ID,
      payload: issuesLabeledPayload({
        sender: { login: 'someone', extra: { nested: true } },
        installation: { id: 123 },
      }),
    });
    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: REPO, issue: 42 },
      requestId: DELIVERY_ID,
      pipeline: 'claude',
      params: { mode: 'implement' },
    });
  });

  // #1993: `agent-option:cross-repo` -- present on the anchor's full label
  // set (not just the single triggering `label`) -> params.crossRepo.
  describe('agent-option:cross-repo (#1993)', () => {
    it('sets params.crossRepo on an issues labeled delivery when the anchor carries the option', () => {
      const result = interpretDelivery({
        event: 'issues',
        deliveryId: DELIVERY_ID,
        payload: issuesLabeledPayload({
          label: { name: 'agent:claude' },
          issue: {
            state: 'open',
            number: 42,
            title: 'Issue title',
            body: 'Issue body',
            labels: [
              { name: 'agent:claude' },
              { name: 'agent-option:cross-repo' },
            ],
          },
        }),
      });
      expect(result).toMatchObject({
        kind: 'request',
        params: { mode: 'implement', crossRepo: 'true' },
      });
    });

    it('leaves params.crossRepo unset on an issues labeled delivery without the option', () => {
      const result = interpretDelivery({
        event: 'issues',
        deliveryId: DELIVERY_ID,
        payload: issuesLabeledPayload({
          label: { name: 'agent:claude' },
          issue: {
            state: 'open',
            number: 42,
            title: 'Issue title',
            body: 'Issue body',
            labels: [{ name: 'agent:claude' }],
          },
        }),
      });
      expect(result.kind).toBe('request');
      if (result.kind !== 'request') throw new Error('expected admission');
      expect(result.params).toEqual({ mode: 'implement' });
    });

    it('sets params.crossRepo on a pull_request implement dispatch', () => {
      const result = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: pullRequestLabeledPayload({
          label: { name: 'agent:codex' },
          pull_request: {
            state: 'open',
            number: 7,
            title: 'Pull request title',
            body: 'Pull request body',
            labels: [
              { name: 'agent:codex' },
              { name: 'agent-option:cross-repo' },
            ],
          },
        }),
      });
      expect(result).toMatchObject({
        kind: 'request',
        params: { mode: 'implement', crossRepo: 'true' },
      });
    });

    it('sets params.crossRepo on a pull_request review dispatch', () => {
      const result = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: pullRequestLabeledPayload({
          label: { name: 'review:codex' },
          pull_request: {
            state: 'open',
            number: 7,
            title: 'Pull request title',
            body: 'Pull request body',
            labels: [
              { name: 'review:codex' },
              { name: 'agent-option:cross-repo' },
            ],
          },
        }),
      });
      expect(result).toMatchObject({
        kind: 'request',
        params: { mode: 'review', crossRepo: 'true' },
      });
    });

    it('sets params.crossRepo on a reply dispatch when the replied-to issue carries the option', () => {
      const result = interpretDelivery({
        event: 'issue_comment',
        deliveryId: DELIVERY_ID,
        payload: issueCommentPayload({
          issue: {
            state: 'open',
            number: 9,
            title: 'Issue title',
            body: 'Issue body',
            labels: [
              { name: 'agent:claude' },
              { name: 'agent-option:cross-repo' },
            ],
          },
        }),
      });
      expect(result).toMatchObject({
        kind: 'request',
        params: { mode: 'reply', crossRepo: 'true' },
      });
    });
  });

  it('never throws across the whole case table', () => {
    for (const { event, payload } of cases) {
      expect(() =>
        interpretDelivery({ event, deliveryId: DELIVERY_ID, payload }),
      ).not.toThrow();
    }
  });
});

// #1190: `checkRepository` moved from an equality check against
// `controlPlaneRepository()` to `isControlPlaneRepository()`'s allow-list
// membership check. These prove the allow-list is actually consulted here,
// not just in deployment.test.ts's unit tests of the predicate itself.
describe('interpretDelivery repository allow-list (#1190)', () => {
  const SECOND_REPO = 'other-org/other-repo';

  afterEach(() => {
    delete process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'];
    delete process.env['AGENT_LCARS_WATCHED_REPOS'];
  });

  it('admits a second repository once the allow-list env var lists it', () => {
    process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
      `${REPO},${SECOND_REPO}`;
    process.env['AGENT_LCARS_WATCHED_REPOS'] = JSON.stringify([
      { owner: 'jlapenna', name: 'agent-lcars' },
      { owner: 'other-org', name: 'other-repo' },
    ]);

    const result = interpretDelivery({
      event: 'issues',
      deliveryId: DELIVERY_ID,
      payload: issuesLabeledPayload({
        repository: { full_name: SECOND_REPO },
      }),
    });

    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: SECOND_REPO, issue: 42 },
      requestId: DELIVERY_ID,
      pipeline: 'claude',
      params: { mode: 'implement' },
    });
  });

  it('still ignores a repository absent from the configured allow-list', () => {
    process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
      `${REPO},${SECOND_REPO}`;
    process.env['AGENT_LCARS_WATCHED_REPOS'] = JSON.stringify([
      { owner: 'jlapenna', name: 'agent-lcars' },
      { owner: 'other-org', name: 'other-repo' },
    ]);

    const result = interpretDelivery({
      event: 'issues',
      deliveryId: DELIVERY_ID,
      payload: issuesLabeledPayload({
        repository: { full_name: 'unlisted-org/unlisted-repo' },
      }),
    });

    expect(result).toEqual({ kind: 'ignore', reason: 'wrong-repo' });
  });

  it('ignores coding-agent intake when a watched repository declares agents: false', () => {
    const GOOSE_ONLY_REPO = 'jlapenna/jclaw';
    process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
      `${REPO},${GOOSE_ONLY_REPO}`;
    process.env['AGENT_LCARS_WATCHED_REPOS'] = JSON.stringify([
      { owner: 'jlapenna', name: 'agent-lcars' },
      { owner: 'jlapenna', name: 'jclaw', agents: false },
    ]);

    expect(
      interpretDelivery({
        event: 'issues',
        deliveryId: DELIVERY_ID,
        payload: issuesLabeledPayload({
          repository: { full_name: GOOSE_ONLY_REPO },
        }),
      }),
    ).toEqual({ kind: 'ignore', reason: 'agents-disabled' });

    expect(
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'opened',
          repository: { full_name: GOOSE_ONLY_REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 83,
            title: 'Goose PR',
            body: 'Body',
            user: { login: 'jlapenna', type: 'User' },
            head: { ref: 'feat/test', sha: 'a'.repeat(40) },
            labels: [],
          },
          sender: { login: 'jlapenna' },
        },
      }),
    ).toEqual({ kind: 'ignore', reason: 'agents-disabled' });

    expect(
      interpretDelivery({
        event: 'issue_comment',
        deliveryId: DELIVERY_ID,
        payload: issueCommentPayload({
          repository: { full_name: GOOSE_ONLY_REPO },
          comment: { body: '/review', author_association: 'OWNER' },
        }),
      }),
    ).toEqual({ kind: 'ignore', reason: 'agents-disabled' });
  });
});

describe('unified cross-model PR review intake', () => {
  // Joe's rule: the review mechanism is the same in every repository. A
  // branch on a repository name, or on "this repository versus the others",
  // fails here.
  describe('is identical in every repository', () => {
    const OTHER_REPO = 'supersprinklesracing/sprinkles';
    const decide = (
      repo: string,
      action: string,
      author: string,
      labels: string[],
    ) => {
      const result = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action,
          repository: { full_name: repo },
          pull_request: {
            state: 'open',
            draft: false,
            number: 91,
            title: 'feat: change',
            body: 'Change.',
            user: { login: author, type: 'User' },
            head: { ref: 'feat/change', sha: 'c'.repeat(40) },
            labels: labels.map((name) => ({ name })),
          },
          sender: { login: 'jlapenna' },
        },
      });
      return JSON.parse(JSON.stringify(result).replaceAll(repo, '<repo>'));
    };

    beforeEach(() => {
      process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
        `${REPO},${OTHER_REPO}`;
      process.env['AGENT_LCARS_WATCHED_REPOS'] = JSON.stringify([
        { owner: 'jlapenna', name: 'agent-lcars' },
        { owner: 'supersprinklesracing', name: 'sprinkles' },
      ]);
    });
    afterEach(() => {
      delete process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'];
      delete process.env['AGENT_LCARS_WATCHED_REPOS'];
    });

    const actions = ['opened', 'ready_for_review', 'synchronize', 'reopened'];
    const authors = ['jlapenna', 'agent-lcars[bot]', 'github-actions[bot]'];
    const labelSets = [
      [],
      ['review'],
      ['review:codex'],
      ['status:needs-human'],
      ['bot:renovate'],
    ];
    const cases = actions.flatMap((action) =>
      authors.flatMap((author) =>
        labelSets.map((labels) => ({ action, author, labels })),
      ),
    );

    it.each(cases)(
      '$action by $author with labels $labels',
      ({ action, author, labels }) => {
        const here = decide(REPO, action, author, labels);
        expect(decide(OTHER_REPO, action, author, labels)).toEqual(here);
        expect(here).toMatchObject({
          kind: 'request',
          params: { mode: 'review', reviewIntent: 'automatic-current-head' },
        });
      },
    );
  });

  it('auto-triggers Claude review with Antigravity fallback when a Codex PR opens ready for review', () => {
    const result = interpretDelivery({
      event: 'pull_request',
      deliveryId: DELIVERY_ID,
      payload: {
        action: 'opened',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          draft: false,
          number: 77,
          title: 'feat: codex change',
          body: 'Implemented by Codex.\n\n<!-- attempt-claim:g1:jlapenna/agent-lcars#42/r1 -->',
          user: { login: 'agent-lcars[bot]', type: 'Bot' },
          head: { ref: 'codex/issue-42', sha: 'a'.repeat(40) },
          labels: [],
        },
        sender: { login: 'agent-lcars[bot]' },
      },
    });
    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: REPO, issue: 77 },
      pipeline: 'claude',
      params: { mode: 'review', reviewHead: 'a'.repeat(40) },
      fallbackPipelines: ['agy', 'opencode', 'codex'],
      reviewContext: {
        authorPipeline: 'codex',
        claimRunId: 'jlapenna/agent-lcars#42/r1',
      },
    });
  });

  it('auto-triggers Codex review with Antigravity fallback when a Claude PR becomes ready_for_review', () => {
    const result = interpretDelivery({
      event: 'pull_request',
      deliveryId: DELIVERY_ID,
      payload: {
        action: 'ready_for_review',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          draft: false,
          number: 78,
          title: 'feat: claude change',
          body: 'Implemented by Claude.',
          user: { login: 'claude[bot]', type: 'Bot' },
          head: { ref: 'claude/issue-43', sha: 'b'.repeat(40) },
          labels: [],
        },
        sender: { login: 'claude[bot]' },
      },
    });
    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: REPO, issue: 78 },
      pipeline: 'codex',
      params: { mode: 'review' },
      fallbackPipelines: ['agy', 'opencode', 'claude'],
      reviewContext: {
        authorPipeline: 'claude',
      },
    });
  });

  it('auto-triggers Claude review with Codex fallback when an Antigravity PR opens', () => {
    const result = interpretDelivery({
      event: 'pull_request',
      deliveryId: DELIVERY_ID,
      payload: {
        action: 'opened',
        repository: { full_name: REPO },
        pull_request: {
          state: 'open',
          draft: false,
          number: 79,
          title: 'feat: agy change',
          body: 'Co-Authored-By: Antigravity <noreply@google.com>',
          user: { login: 'agent-lcars[bot]', type: 'Bot' },
          head: { ref: 'agy/issue-44', sha: 'c'.repeat(40) },
          labels: [],
        },
        sender: { login: 'agent-lcars[bot]' },
      },
    });
    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: REPO, issue: 79 },
      pipeline: 'claude',
      params: { mode: 'review' },
      fallbackPipelines: ['codex', 'opencode', 'agy'],
      reviewContext: {
        authorPipeline: 'agy',
      },
    });
  });

  it('ignores drafts and unattended dependency-bot PRs while keeping qualified runtime/submodule updates reviewable', () => {
    expect(
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'opened',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: true,
            number: 80,
            title: 'WIP',
            user: { login: 'jlapenna' },
            labels: [],
          },
          sender: { login: 'jlapenna' },
        },
      }),
    ).toEqual({ kind: 'ignore', reason: 'draft-pull-request' });

    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect(
        interpretDelivery({
          event: 'pull_request',
          deliveryId: DELIVERY_ID,
          payload: {
            action,
            repository: { full_name: REPO },
            pull_request: {
              state: 'open',
              draft: false,
              number: 81,
              title: 'chore(deps): update deps',
              user: { login: 'renovate[bot]' },
              head: { ref: 'renovate/all-minor-patch', sha: 'd'.repeat(40) },
              labels: [],
            },
            sender: { login: 'renovate[bot]' },
          },
        }),
      ).toEqual({ kind: 'ignore', reason: 'excluded-review-author' });
    }

    expect(
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'opened',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 811,
            title: 'chore(deps): bump actions/checkout',
            user: { login: 'dependabot[bot]' },
            head: {
              ref: 'dependabot/github_actions/actions-checkout-5',
              sha: 'e'.repeat(40),
            },
            labels: [],
          },
          sender: { login: 'dependabot[bot]' },
        },
      }),
    ).toEqual({ kind: 'ignore', reason: 'excluded-review-author' });

    for (const headRef of [
      'renovate/runner-cli-runtimes',
      'renovate/major-runner-cli-runtimes',
    ]) {
      expect(
        interpretDelivery({
          event: 'pull_request',
          deliveryId: DELIVERY_ID,
          payload: {
            action: 'ready_for_review',
            repository: { full_name: REPO },
            pull_request: {
              state: 'open',
              draft: false,
              number: 812,
              title: 'chore(deps): update qualified dependency',
              user: { login: 'renovate[bot]' },
              head: { ref: headRef, sha: 'f'.repeat(40) },
              labels: [],
            },
            sender: { login: 'jlapenna' },
          },
        }),
      ).toMatchObject({ kind: 'request', params: { mode: 'review' } });
    }

    // A non-qualified Renovate draft major marked ready by a maintainer with
    // untouched bot commits stays on the publisher fast path...
    expect(
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'ready_for_review',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 813,
            title: 'chore(deps): update major dependency',
            user: { login: 'renovate[bot]' },
            head: { ref: 'renovate/major-nextjs', sha: '1'.repeat(40) },
            labels: [],
          },
          sender: { login: 'jlapenna' },
        },
      }),
    ).toEqual({ kind: 'ignore', reason: 'excluded-review-author' });

    // ...whereas a maintainer or agent pushing a fix commit (`synchronize`)
    // onto an open Renovate PR dispatches review automatically.
    expect(
      interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'synchronize',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 814,
            title: 'chore(deps): update major dependency',
            user: { login: 'renovate[bot]' },
            head: { ref: 'renovate/major-nextjs', sha: '2'.repeat(40) },
            labels: [],
          },
          sender: { login: 'jlapenna' },
        },
      }),
    ).toMatchObject({ kind: 'request', params: { mode: 'review' } });
  });

  it('supports the unified review label and redirects same-model review:* labels to the opposite model', () => {
    const unified = interpretDelivery({
      event: 'pull_request',
      deliveryId: DELIVERY_ID,
      payload: pullRequestLabeledPayload({
        label: { name: 'review' },
        pull_request: {
          state: 'open',
          number: 82,
          title: 'Codex PR',
          body: 'Fix',
          // The fleet App opens PRs for every pipeline; the branch names Codex.
          head: { ref: 'codex/fix', sha: '2'.repeat(40) },
          user: { login: 'agent-lcars[bot]' },
          labels: [{ name: 'review' }],
        },
      }),
    });
    expect(unified).toMatchObject({
      kind: 'request',
      pipeline: 'claude',
      fallbackPipelines: ['agy', 'opencode', 'codex'],
      params: { mode: 'review' },
    });

    const redirected = interpretDelivery({
      event: 'pull_request',
      deliveryId: DELIVERY_ID,
      payload: pullRequestLabeledPayload({
        label: { name: 'review:codex' },
        pull_request: {
          state: 'open',
          number: 83,
          title: 'Codex PR labeled review:codex',
          body: 'Fix',
          // The fleet App opens PRs for every pipeline; the branch names Codex.
          head: { ref: 'codex/fix', sha: '3'.repeat(40) },
          user: { login: 'agent-lcars[bot]' },
          labels: [{ name: 'review:codex' }],
        },
      }),
    });
    expect(redirected).toMatchObject({
      kind: 'request',
      pipeline: 'claude',
      fallbackPipelines: ['agy', 'opencode', 'codex'],
      labelRouting: {
        mode: 'review',
        trigger: 'review:codex',
        crossModelOverride: true,
      },
    });
  });

  it.each([
    ['an agent mention on an issue', '@claude please fix it', undefined],
    [
      'a /review command on a pull request',
      '/review',
      { url: 'https://api.github.com/repos/jlapenna/agent-lcars/pulls/84' },
    ],
  ])(
    'ignores a console reply carrying %s; the console already decided its dispatch',
    (_case, text, pullRequest) => {
      const result = interpretDelivery({
        event: 'issue_comment',
        deliveryId: DELIVERY_ID,
        payload: issueCommentPayload({
          issue: {
            state: 'open',
            number: 84,
            title: 'Issue title',
            body: 'Issue body',
            ...(pullRequest ? { pull_request: pullRequest } : {}),
            labels: [{ name: 'agent:claude' }],
          },
          comment: {
            body: withConsoleReplyMarker(text),
            author_association: 'OWNER',
          },
        }),
      });
      expect(result).toEqual({ kind: 'ignore', reason: 'console-reply' });
    },
  );

  it('supports /review comment command on pull requests', () => {
    const result = interpretDelivery({
      event: 'issue_comment',
      deliveryId: DELIVERY_ID,
      payload: issueCommentPayload({
        issue: {
          state: 'open',
          number: 84,
          title: 'Claude PR',
          body: 'Implemented by Claude',
          pull_request: {
            url: 'https://api.github.com/repos/jlapenna/agent-lcars/pulls/84',
          },
          user: { login: 'claude[bot]' },
          labels: [],
        },
        comment: {
          body: '/review',
          author_association: 'OWNER',
        },
      }),
    });
    expect(result).toMatchObject({
      kind: 'request',
      taskId: { repo: REPO, issue: 84 },
      pipeline: 'codex',
      fallbackPipelines: ['agy', 'opencode', 'claude'],
      params: { mode: 'review' },
    });
  });

  it('reviews a push in every repository, labeled or not, while still excluding Renovate', () => {
    const MEMBER_REPO = 'jlapenna/sync-padd';
    process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] =
      `${REPO},${MEMBER_REPO}`;
    process.env['AGENT_LCARS_WATCHED_REPOS'] = JSON.stringify([
      { owner: 'jlapenna', name: 'agent-lcars' },
      { owner: 'jlapenna', name: 'sync-padd' },
    ]);
    try {
      const synced = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'synchronize',
          repository: { full_name: MEMBER_REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 223,
            title: 'ci: adopt shared lcars publisher',
            body: 'Generated with [Claude Code]',
            user: { login: 'jlapenna', type: 'User' },
            head: { ref: 'claude/publisher', sha: 'd'.repeat(40) },
            labels: [{ name: 'review:codex' }],
          },
          sender: { login: 'jlapenna' },
        },
      });
      expect(synced).toMatchObject({
        kind: 'request',
        taskId: { repo: MEMBER_REPO, issue: 223 },
        pipeline: 'codex',
        params: { mode: 'review' },
      });

      const unlabeledSync = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'synchronize',
          repository: { full_name: MEMBER_REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 224,
            title: 'feat: regular behind-branch sync without review label',
            user: { login: 'jlapenna', type: 'User' },
            head: { ref: 'feat/sync', sha: 'e'.repeat(40) },
            labels: [],
          },
          sender: { login: 'agent-lcars[bot]' },
        },
      });
      expect(unlabeledSync).toMatchObject({
        kind: 'request',
        taskId: { repo: MEMBER_REPO, issue: 224 },
        params: { mode: 'review' },
      });

      const renovate = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'synchronize',
          repository: { full_name: MEMBER_REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 225,
            title: 'chore(deps): bump vitest',
            user: { login: 'renovate[bot]', type: 'Bot' },
            head: { ref: 'renovate/vitest', sha: 'e'.repeat(40) },
            labels: [{ name: 'review' }],
          },
          sender: { login: 'renovate[bot]' },
        },
      });
      expect(renovate).toEqual({
        kind: 'ignore',
        reason: 'excluded-review-author',
      });

      const fork = interpretDelivery({
        event: 'pull_request',
        deliveryId: DELIVERY_ID,
        payload: {
          action: 'opened',
          repository: { full_name: REPO },
          pull_request: {
            state: 'open',
            draft: false,
            number: 226,
            title: 'feat: external fork PR',
            user: { login: 'attacker', type: 'User' },
            head: {
              ref: 'feat/fork',
              sha: 'f'.repeat(40),
              repo: { full_name: 'attacker/agent-lcars' },
            },
            labels: [],
          },
          sender: { login: 'attacker' },
        },
      });
      expect(fork).toEqual({
        kind: 'ignore',
        reason: 'fork-pull-request',
      });
    } finally {
      delete process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'];
      delete process.env['AGENT_LCARS_WATCHED_REPOS'];
    }
  });
});
