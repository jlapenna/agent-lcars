import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { expect, it } from 'vitest';

import {
  acceptanceHistory,
  assessAcceptance,
  readAcceptance,
} from './acceptance';

const row = {
  criterion: 'Report opens',
  status: 'unknown',
  evidence: 'Browser journey',
  check: 'E2E',
};
const block = (rows: unknown) =>
  '```lcars-acceptance\n' + JSON.stringify(rows) + '\n```';
const review = {
  id: 3,
  state: 'APPROVED',
  commit_id: 'a'.repeat(40),
  user: { login: REVIEWER_BOT_LOGIN },
  body: block([row]) + '\n<!-- attempt-claim:g1:review -->',
};
const check = {
  name: 'E2E',
  head_sha: review.commit_id,
  id: 4,
  app: { slug: 'github-actions' },
  conclusion: 'success',
};
it('supports legacy bodies and rejects malformed, repeated and unbounded claims', () => {
  expect(readAcceptance('Reviewed')).toBeUndefined();
  expect(readAcceptance(review.body.replaceAll('\n', '\r\n'))).toEqual([row]);
  for (const body of [
    block([]),
    block([row, row]),
    block([{ ...row, evidence: ' ' }]),
    block([{ ...row, status: 'OK' }]),
    block([row]) + '\n' + block([row]),
    block([row]).slice(0, -2),
  ]) {
    expect(readAcceptance(body)).toBeNull();
  }
});
it('requires the reviewer identity and attempt and invalidates old revisions and dismissed verdicts', () => {
  expect(
    acceptanceHistory([
      { ...review, user: { login: 'author' } },
      { ...review, body: block([row]) },
    ]),
  ).toEqual([]);
  for (const r of [
    { ...review, state: 'DISMISSED' },
    { ...review, commit_id: 'b'.repeat(40) },
  ]) {
    expect(
      assessAcceptance(acceptanceHistory([r]), review.commit_id, [check])[0]
        ?.rows[0]?.status,
    ).toBe('stale');
  }
  const history = acceptanceHistory([
    review,
    { ...review, id: 5, body: 'Approved\n<!-- attempt-claim:g2:review -->' },
  ]);
  expect(
    assessAcceptance(history, review.commit_id, [check]).map((r) => r.stale),
  ).toEqual([false, true]);
});
it('refreshes only an unambiguous Actions check on the reviewed head', () => {
  const history = acceptanceHistory([review]);
  const read = (checks: (typeof check)[]) =>
    assessAcceptance(history, review.commit_id, checks)[0]?.rows[0]?.status;
  expect(read([check])).toBe('passed');
  expect(read([{ ...check, conclusion: 'failure' }])).toBe('failed');
  for (const checks of [
    [],
    [check, check],
    [{ ...check, head_sha: 'stale' }],
    [{ ...check, app: { slug: 'other' } }],
    [{ ...check, conclusion: 'skipped' }],
  ])
    expect(read(checks)).toBe('unknown');
});
