import { describe, expect, it } from 'vitest';

import {
  assessRegressionCoverage,
  readRegressionCoverage,
} from './regression-coverage';

const head = 'a'.repeat(40);
const finding = {
  id: 'finding:1',
  invariant: 'One writer',
  reproducer: 'Replay a completion after cancellation',
  disposition: 'blocking',
  classification: 'initial',
  evidence: 'The stale callback writes',
};
const block = (tag: string, data: unknown) =>
  '```' + tag + '\n' + JSON.stringify(data) + '\n```';
const caseRow = {
  findingId: finding.id,
  requirementId: 'owner-fence',
  test: 'runs-router.test.ts: refuses a stale claimant',
  assertion: 'The old claimant receives 409 and the new run remains live',
  check: 'Full verification (console)',
  checkId: 33,
};
const manifest = { head, cases: [caseRow] };
function fixture() {
  const current = {
    id: 10,
    commit: head,
    stale: false,
    rows: [
      {
        id: 'owner-fence',
        scope: 'ci',
        status: 'passed',
        check: caseRow.check,
      },
    ],
  };
  const reviews = [
    {
      id: 1,
      state: 'CHANGES_REQUESTED',
      commit_id: 'b'.repeat(40),
      user: { login: 'agent-lcars-reviewer[bot]' },
      body:
        block('lcars-findings', [finding]) + '\n<!-- attempt-claim:prior -->',
    },
    {
      id: 10,
      state: 'APPROVED',
      commit_id: head,
      user: { login: 'agent-lcars-reviewer[bot]' },
      body:
        block('lcars-findings', [{ ...finding, disposition: 'resolved' }]) +
        '\n' +
        block('lcars-coverage', manifest) +
        '\n<!-- attempt-claim:current -->',
    },
  ];
  const checks = [
    {
      id: 33,
      name: caseRow.check,
      head_sha: head,
      app: { slug: 'github-actions' },
      status: 'completed',
      conclusion: 'success',
    },
  ];
  return { reviews, head, current, checks };
}
describe('regression coverage preflight', () => {
  it('uses explicit semantic evidence only from the current trusted review and successful exact-head check', () => {
    expect(assessRegressionCoverage(fixture())).toEqual({
      requiresRegression: true,
      reason: 'all-findings-proven',
      receipt: {
        head,
        review: 10,
        findings: [finding.id],
        checks: [33],
        assertions: 1,
      },
    });
  });
  it('keeps legacy absence and malformed coverage distinct', () => {
    expect(readRegressionCoverage('No coverage attested')).toBeUndefined();
    expect(readRegressionCoverage(block('lcars-coverage', manifest))).toEqual(
      manifest,
    );
    expect(
      readRegressionCoverage(block('lcars-coverage', { head, cases: [] })),
    ).toBeNull();
    expect(
      readRegressionCoverage(
        block('lcars-coverage', manifest) +
          '\n' +
          block('lcars-coverage', manifest),
      ),
    ).toBeNull();
  });
  it.each([
    {
      name: 'pending check',
      change: { status: 'in_progress', conclusion: null },
    },
    { name: 'failed check', change: { conclusion: 'failure' } },
    { name: 'different check instance', change: { id: 34 } },
    { name: 'different check name', change: { name: 'Generic green suite' } },
    { name: 'stale check head', change: { head_sha: 'b'.repeat(40) } },
    { name: 'untrusted check app', change: { app: { slug: 'untrusted-app' } } },
  ])('dispatches with $name', ({ change }) => {
    const data = fixture();
    Object.assign(data.checks[0]!, change);
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
  it('rejects missing or ambiguous checks', () => {
    const data = fixture();
    expect(
      assessRegressionCoverage({ ...data, checks: [] }).receipt,
    ).toBeUndefined();
    expect(
      assessRegressionCoverage({
        ...data,
        checks: [...data.checks, { ...data.checks[0]!, id: 34 }],
      }).receipt,
    ).toBeUndefined();
  });
  it.each([
    { name: 'unknown criterion', change: { status: 'unknown' } },
    { name: 'failed criterion', change: { status: 'failed' } },
    { name: 'deployment scope', change: { scope: 'deployment' } },
    { name: 'wrong requirement ID', change: { id: 'other' } },
    { name: 'wrong CI requirement check', change: { check: 'Other job' } },
    { name: 'carried-forward criterion', change: { carriedForward: true } },
  ])('dispatches with $name', ({ change }) => {
    const data = fixture();
    Object.assign(data.current.rows[0]!, change);
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
  it('does not infer semantic coverage from a green suite or untrusted author manifest', () => {
    const data = fixture();
    data.reviews[1]!.body =
      block('lcars-findings', [{ ...finding, disposition: 'resolved' }]) +
      '\n<!-- attempt-claim:current -->';
    data.reviews.push({
      ...data.reviews[1]!,
      id: 11,
      user: { login: 'jlapenna' },
      body: block('lcars-coverage', manifest),
    });
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
  it('requires every corrected finding, including one in a dismissed old review', () => {
    const data = fixture();
    data.reviews.unshift({
      ...data.reviews[0]!,
      id: 2,
      state: 'DISMISSED',
      body:
        block('lcars-findings', [{ ...finding, id: 'finding:2' }]) +
        '\n<!-- attempt-claim:older -->',
    });
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
  it('requires coverage for a dismissed blocker reviewed on this same head', () => {
    const data = fixture();
    const second = { ...finding, id: 'finding:2' };
    data.reviews.unshift({
      ...data.reviews[0]!,
      id: 2,
      state: 'DISMISSED',
      commit_id: head,
      body:
        block('lcars-findings', [second]) +
        '\n<!-- attempt-claim:same-head -->',
    });
    data.reviews[2]!.body =
      block('lcars-findings', [
        { ...finding, disposition: 'resolved' },
        { ...second, disposition: 'resolved' },
      ]) +
      '\n' +
      block('lcars-coverage', manifest) +
      '\n<!-- attempt-claim:current -->';
    expect(assessRegressionCoverage(data)).toMatchObject({
      requiresRegression: true,
      reason: 'incomplete-finding-coverage',
    });
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
  it('requests ordinary investigation for unknown dismissed blocker history even without parsed IDs', () => {
    const data = fixture();
    data.reviews[0]!.state = 'DISMISSED';
    data.reviews[0]!.body = 'Earlier blocker\n<!-- attempt-claim:older -->';
    expect(assessRegressionCoverage(data)).toEqual({
      requiresRegression: true,
      reason: 'unknown-finding-history',
    });
    data.reviews[0]!.commit_id = head;
    expect(assessRegressionCoverage(data)).toEqual({
      requiresRegression: true,
      reason: 'unknown-finding-history',
    });
  });
  it('does not turn unknown legacy change-request history into a complete finding set', () => {
    const data = fixture();
    data.reviews.unshift({
      ...data.reviews[0]!,
      id: 2,
      body: 'A prior blocker without a receipt\n<!-- attempt-claim:older -->',
    });
    expect(assessRegressionCoverage(data).reason).toBe(
      'unknown-finding-history',
    );
  });
  it('refuses an unresolved or untrusted current finding receipt and a stale manifest', () => {
    for (const body of [
      block('lcars-findings', [finding]) +
        '\n' +
        block('lcars-coverage', manifest),
      block('lcars-findings', [{ ...finding, disposition: 'resolved' }]) +
        '\n' +
        block('lcars-coverage', { ...manifest, head: 'c'.repeat(40) }),
    ]) {
      const data = fixture();
      data.reviews[1]!.body = body + '\n<!-- attempt-claim:current -->';
      expect(assessRegressionCoverage(data).receipt).toBeUndefined();
    }
    const data = fixture();
    data.reviews[1]!.user.login = 'author';
    expect(assessRegressionCoverage(data).receipt).toBeUndefined();
  });
});
