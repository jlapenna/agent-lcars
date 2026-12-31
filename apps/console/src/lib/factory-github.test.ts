import { expect, it, vi } from 'vitest';

import { reviewSnapshot } from './factory-github';

const client = vi.hoisted(() => ({
  rest: {
    pulls: { listReviews: vi.fn(), get: vi.fn() },
    checks: { listForRef: vi.fn() },
  },
}));
vi.mock('./github-client', () => ({
  getGithubClient: () => client,
  parseRepoFilterParam: (repo: string) =>
    repo === 'example/project'
      ? { owner: 'example', name: 'project' }
      : undefined,
}));

it.each([true, false])(
  'reads real identified receipts and exposes only explicit verified coverage (manifest=%s)',
  async (includeManifest) => {
    const head = 'a'.repeat(40);
    const check = 'Full verification (console)';
    const block = (tag: string, data: unknown) =>
      '```' + tag + '\n' + JSON.stringify(data) + '\n```';
    const finding = {
      id: 'finding:1',
      invariant: 'One writer',
      reproducer: 'Duplicate callback after cancellation',
      disposition: 'blocking',
      classification: 'initial',
      evidence: 'A stale owner could write',
    };
    const requirement = {
      id: 'owner-fence',
      scope: 'ci',
      criterion: 'Only the active owner writes',
      status: 'failed',
      evidence: 'Regression observed',
      check,
    };
    const marked = (body: string) => body + '\n<!-- attempt-claim:review -->';
    client.rest.pulls.listReviews.mockResolvedValue({
      data: [
        {
          id: 1,
          state: 'CHANGES_REQUESTED',
          commit_id: 'b'.repeat(40),
          user: { login: 'agent-lcars-reviewer[bot]', type: 'Bot' },
          body: marked(
            block('lcars-findings', [finding]) +
              '\n' +
              block('lcars-acceptance', [requirement]),
          ),
        },
        {
          id: 2,
          state: 'APPROVED',
          commit_id: head,
          user: { login: 'agent-lcars-reviewer[bot]', type: 'Bot' },
          body: marked(
            block('lcars-findings', [{ ...finding, disposition: 'resolved' }]) +
              '\n' +
              block('lcars-acceptance', [
                {
                  ...requirement,
                  status: 'unknown',
                  evidence: 'Exact-head check pending at review',
                },
              ]) +
              (includeManifest
                ? '\n' +
                  block('lcars-coverage', {
                    head,
                    cases: [
                      {
                        findingId: finding.id,
                        requirementId: requirement.id,
                        test: 'runs-router.test.ts: stale owner',
                        assertion:
                          'A stale owner gets 409 and cannot change the run',
                        check,
                        checkId: 33,
                      },
                    ],
                  })
                : ''),
          ),
        },
      ],
    });
    client.rest.pulls.get.mockResolvedValue({ data: { head: { sha: head } } });
    client.rest.checks.listForRef.mockResolvedValue({
      data: {
        total_count: 1,
        check_runs: [
          {
            id: 33,
            name: check,
            status: 'completed',
            conclusion: 'success',
            head_sha: head,
            app: { slug: 'github-actions' },
          },
        ],
      },
    });
    const snapshot = await reviewSnapshot(
      'example/project',
      7,
      Date.now() + 30_000,
    );
    expect(snapshot.approved).toBe(true);
    expect(snapshot.corrected).toBe(true);
    expect(snapshot.history[0]?.rows[0]).toMatchObject({
      id: 'owner-fence',
      status: 'passed',
    });
    expect(Boolean(snapshot.regressionCoverage.receipt)).toBe(includeManifest);
    expect(snapshot.regressionCoverage.reason).toBe(
      includeManifest ? 'all-findings-proven' : 'missing-or-stale-manifest',
    );
  },
);
