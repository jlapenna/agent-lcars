import { describe, expect, it } from 'vitest';

import {
  detectPullRequestAuthorPipeline,
  isAutomatedReviewExcludedAuthor,
  isVerifiedDependencyUpdate,
  parseAttemptClaimRunId,
  selectCrossModelReviewer,
} from './pr-review-routing';

const REPO = 'jlapenna/agent-lcars';

describe('parseAttemptClaimRunId', () => {
  it('extracts the latest attempt-claim runId from a pull request body', () => {
    expect(
      parseAttemptClaimRunId(
        'Summary\n\n<!-- attempt-claim:g1:jlapenna/agent-lcars#42/r1 -->\n<!-- attempt-claim:g2:jlapenna/agent-lcars#42/r2 -->',
      ),
    ).toBe('jlapenna/agent-lcars#42/r2');
    expect(parseAttemptClaimRunId('No marker here')).toBeUndefined();
    expect(parseAttemptClaimRunId(null)).toBeUndefined();
  });
});

describe('detectPullRequestAuthorPipeline', () => {
  it('prioritizes authoritative store pipeline when available', () => {
    expect(
      detectPullRequestAuthorPipeline({
        authorPipelineFromStore: 'agy',
        userLogin: 'agent-lcars[bot]',
        labels: [{ name: 'agent:codex' }],
      }),
    ).toBe('agy');
  });

  it('uses an unambiguous agent:* label when present', () => {
    expect(
      detectPullRequestAuthorPipeline({
        labels: [{ name: 'agent:codex' }, { name: 'type:feature' }],
        userLogin: 'jlapenna',
      }),
    ).toBe('codex');
  });

  it('ignores conflicting multiple agent:* labels and falls back to login/body', () => {
    expect(
      detectPullRequestAuthorPipeline({
        labels: [{ name: 'agent:claude' }, { name: 'agent:opencode' }],
        userLogin: 'jlapenna',
      }),
    ).toBeUndefined();
  });

  it('detects claude[bot] author login', () => {
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'claude[bot]',
      }),
    ).toBe('claude');
  });

  it('detects authoring pipeline from body trailers before shared bot login', () => {
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'agent-lcars[bot]',
        body: 'Implemented fix.\n\nCo-Authored-By: Antigravity <noreply@google.com>',
      }),
    ).toBe('agy');
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'jlapenna',
        body: 'Claude-Session: https://claude.ai/code/session_01ABC',
      }),
    ).toBe('claude');
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'agent-lcars[bot]',
        body: 'Co-Authored-By: OpenCode <noreply@opencode.ai>',
      }),
    ).toBe('opencode');
  });

  it('detects the Claude Code PR description footer so Claude PRs get a Codex review', () => {
    const body =
      '## Fix\n\n- change\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_017WYsJhMBpSzbmYeqBJ9e7q\n';
    const author = detectPullRequestAuthorPipeline({
      userLogin: 'jlapenna',
      body,
    });
    expect(author).toBe('claude');
    expect(
      selectCrossModelReviewer({
        repo: 'jlapenna/agent-lcars',
        authorPipeline: author,
      }),
    ).toMatchObject({
      pipeline: 'codex',
      fallbackPipelines: ['agy', 'opencode', 'claude'],
    });
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'jlapenna',
        body: 'Summary.\n\nhttps://claude.ai/code/session_01ABC',
      }),
    ).toBe('claude');
  });

  it('does not treat an inline Claude session link as Claude authorship', () => {
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'jlapenna',
        body: 'Follow-up to the work in https://claude.ai/code/session_01ABC.',
      }),
    ).toBeUndefined();
  });

  it('detects authoring pipeline from head branch prefix', () => {
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'agent-lcars[bot]',
        headRef: 'agy/fix-widget',
      }),
    ).toBe('agy');
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'jlapenna',
        headRef: 'claude/issue-123',
      }),
    ).toBe('claude');
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'jlapenna',
        headRef: 'codex/issue-123',
      }),
    ).toBe('codex');
  });

  it('names no author for the shared agent-lcars[bot] login without another marker', () => {
    // Every fleet pipeline opens PRs as agent-lcars[bot].
    expect(
      detectPullRequestAuthorPipeline({
        userLogin: 'agent-lcars[bot]',
      }),
    ).toBeUndefined();
  });
});

describe('isAutomatedReviewExcludedAuthor', () => {
  it('excludes dependency and CI bots from automatic PR review', () => {
    expect(isAutomatedReviewExcludedAuthor('renovate[bot]')).toBe(true);
    expect(isAutomatedReviewExcludedAuthor('dependabot[bot]')).toBe(true);
    expect(isAutomatedReviewExcludedAuthor('github-actions[bot]')).toBe(true);
    expect(isAutomatedReviewExcludedAuthor('claude[bot]')).toBe(false);
    expect(isAutomatedReviewExcludedAuthor('agent-lcars[bot]')).toBe(false);
    expect(isAutomatedReviewExcludedAuthor('jlapenna')).toBe(false);
  });
});

describe('selectCrossModelReviewer', () => {
  const select = (
    input: Omit<Parameters<typeof selectCrossModelReviewer>[0], 'repo'>,
  ) => selectCrossModelReviewer({ repo: REPO, ...input });

  it('treats Pi and OpenCode as the same local reviewer', () => {
    expect(
      select({ authorPipeline: 'pi', requestedPipeline: 'opencode' }),
    ).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['codex', 'agy', 'pi'],
      crossModelOverride: true,
    });
    expect(
      select({ authorPipeline: 'opencode', requestedPipeline: 'pi' }),
    ).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['codex', 'agy', 'opencode'],
      crossModelOverride: true,
    });
    expect(select({ requestedPipeline: 'pi' })).toEqual({
      pipeline: 'pi',
      fallbackPipelines: ['claude', 'codex', 'agy'],
      crossModelOverride: false,
    });
  });
  it.each([
    ['Codex', 'codex', 'claude', ['agy', 'opencode', 'codex']],
    ['Claude', 'claude', 'codex', ['agy', 'opencode', 'claude']],
    ['Antigravity', 'agy', 'claude', ['codex', 'opencode', 'agy']],
    ['OpenCode', 'opencode', 'claude', ['codex', 'agy', 'opencode']],
  ] as const)(
    'routes %s PRs to an opposite hosted model, then OpenCode, then the author',
    (_name, authorPipeline, pipeline, fallbackPipelines) => {
      expect(select({ authorPipeline })).toEqual({
        pipeline,
        fallbackPipelines,
        crossModelOverride: false,
      });
    },
  );

  // #3701: with every hosted reviewer out of quota a human PR had no provider
  // left, because neither the order nor the author valve named OpenCode.
  it('gives human PRs OpenCode as the last quota fallback', () => {
    expect(select({})).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['codex', 'agy', 'opencode'],
      crossModelOverride: false,
    });
  });

  it('routes an Antigravity PR to Codex first when review:codex is requested', () => {
    expect(
      select({ authorPipeline: 'agy', requestedPipeline: 'codex' }),
    ).toEqual({
      pipeline: 'codex',
      fallbackPipelines: ['claude', 'opencode', 'agy'],
      crossModelOverride: false,
    });
  });

  it('redirects a same-model review label to the opposite model and sets crossModelOverride', () => {
    expect(
      select({ authorPipeline: 'codex', requestedPipeline: 'codex' }),
    ).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['agy', 'opencode', 'codex'],
      crossModelOverride: true,
    });
    expect(
      select({ authorPipeline: 'claude', requestedPipeline: 'claude' }),
    ).toEqual({
      pipeline: 'codex',
      fallbackPipelines: ['agy', 'opencode', 'claude'],
      crossModelOverride: true,
    });
  });

  it('adds the authoring model and OpenCode only when the repository supports them', () => {
    expect(
      select({
        authorPipeline: 'claude',
        supportedPipelines: ['codex', 'agy'],
      }),
    ).toEqual({
      pipeline: 'codex',
      fallbackPipelines: ['agy'],
      crossModelOverride: false,
    });
    expect(select({ supportedPipelines: ['claude', 'codex', 'agy'] })).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['codex', 'agy'],
      crossModelOverride: false,
    });
  });

  it('uses the same order behind an explicit review:* label on a human PR', () => {
    expect(select({ requestedPipeline: 'codex' })).toEqual({
      pipeline: 'codex',
      fallbackPipelines: ['claude', 'agy', 'opencode'],
      crossModelOverride: false,
    });
    expect(select({ requestedPipeline: 'claude' })).toEqual({
      pipeline: 'claude',
      fallbackPipelines: ['codex', 'agy', 'opencode'],
      crossModelOverride: false,
    });
    expect(select({ requestedPipeline: 'opencode' })).toEqual({
      pipeline: 'opencode',
      fallbackPipelines: ['claude', 'codex', 'agy'],
      crossModelOverride: false,
    });
  });
});

describe('isVerifiedDependencyUpdate', () => {
  const head = 'a'.repeat(40);
  const base = {
    authorLogin: 'renovate[bot]',
    headRef: 'renovate/vitest',
    headOid: head,
    commits: {
      totalCount: 1,
      nodes: [
        { oid: head, authorLogin: 'renovate[bot]', signedByGitHub: true },
      ],
    },
  };

  it('accepts a pull request only the bot has committed to', () => {
    expect(isVerifiedDependencyUpdate(base)).toBe(true);
    expect(
      isVerifiedDependencyUpdate({
        ...base,
        authorLogin: 'dependabot[bot]',
        headRef: 'dependabot/npm_and_yarn/vitest-4',
        commits: {
          totalCount: 1,
          nodes: [
            { oid: head, authorLogin: 'dependabot[bot]', signedByGitHub: true },
          ],
        },
      }),
    ).toBe(true);
  });

  it('accepts an Anthropic review dependency update, which needs no qualification', () => {
    expect(
      isVerifiedDependencyUpdate({
        ...base,
        headRef: 'renovate/anthropic-review-workflow',
      }),
    ).toBe(true);
  });

  it.each([
    ['another author', { authorLogin: 'jlapenna' }],
    [
      'a qualification branch',
      { headRef: 'renovate/major-runner-cli-runtimes' },
    ],
    ['unread commits', { commits: undefined }],
    ['no commits', { commits: { totalCount: 0, nodes: [] } }],
    [
      'more commits than were read',
      { commits: { ...base.commits, totalCount: 2 } },
    ],
    ['a head outside the commit list', { headOid: 'b'.repeat(40) }],
    [
      'a commit by someone else',
      {
        commits: {
          totalCount: 1,
          nodes: [{ oid: head, authorLogin: 'jlapenna', signedByGitHub: true }],
        },
      },
    ],
    [
      'an unsigned commit',
      {
        commits: {
          totalCount: 1,
          nodes: [
            { oid: head, authorLogin: 'renovate[bot]', signedByGitHub: false },
          ],
        },
      },
    ],
  ])('rejects %s', (_case, overrides) => {
    expect(isVerifiedDependencyUpdate({ ...base, ...overrides })).toBe(false);
  });
});
