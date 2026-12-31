import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { expect, it } from 'vitest';

import {
  acceptanceHistory,
  assessAcceptance,
  missingAcceptanceIds,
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

const identified = {
  ...row,
  id: 'report.opens',
  scope: 'ci',
};
it('validates identified receipts without guessing IDs or scopes for legacy rows', () => {
  expect(readAcceptance(block([identified]))).toEqual([identified]);
  expect(
    readAcceptance(block([{ ...identified, reconciles: ['old.report'] }])),
  ).toEqual([{ ...identified, reconciles: ['old.report'] }]);
  for (const rows of [
    [row, identified],
    [{ ...identified, id: 'has spaces' }],
    [{ ...identified, scope: undefined }],
    [{ ...identified, check: undefined }],
    [{ ...identified, scope: 'source' }],
    [{ ...identified, scope: 'deployment' }],
    [{ ...identified, reconciles: [identified.id] }],
    [{ ...identified, reconciles: ['old', 'old'] }],
    [identified, { ...identified, criterion: 'Other behavior' }],
    Array.from({ length: 33 }, (_, i) => ({
      ...identified,
      id: 'r' + i,
      criterion: 'Row ' + i,
    })),
    Array.from({ length: 13 }, (_, i) => ({ ...row, criterion: 'Row ' + i })),
  ])
    expect(readAcceptance(block(rows))).toBeNull();
});

it('preserves renamed, split and omitted requirements across the complete review history', () => {
  const original = { ...identified, status: 'failed' };
  const history = acceptanceHistory([
    {
      ...review,
      body: block([original]) + '\n<!-- attempt-claim:g1:review -->',
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      ...review,
      id: i + 4,
      body:
        block([
          {
            ...identified,
            id: 'report.new',
            criterion: 'Renamed requirement',
            reconciles: [original.id],
          },
        ]) + '\n<!-- attempt-claim:g2:review -->',
    })),
  ]);
  expect(history[0]?.rows).toHaveLength(2);
  const current = assessAcceptance(history.slice(0, 10), review.commit_id, [
    check,
  ])[0]!;
  expect(current.rows[0]).toMatchObject({
    id: 'report.new',
    status: 'passed',
    reconciles: [original.id],
  });
  expect(current.rows[1]).toMatchObject({
    id: original.id,
    status: 'unknown',
    carriedForward: true,
    checkId: undefined,
  });
  expect(
    missingAcceptanceIds(
      [
        review,
        {
          ...review,
          body: block([identified]) + '\n<!-- attempt-claim:g2:review -->',
        },
      ],
      [row],
    ),
  ).toEqual([identified.id]);
  expect(
    missingAcceptanceIds(
      [
        {
          ...review,
          body: block([identified]) + '\n<!-- attempt-claim:g2:review -->',
        },
      ],
      [{ ...identified, criterion: 'Renamed' }],
    ),
  ).toEqual([]);
});

it('retains identities after dismissal and legacy or missing receipts without reusing proof', () => {
  for (const body of [block([row]), 'Reviewed']) {
    const history = acceptanceHistory([
      {
        ...review,
        state: 'DISMISSED',
        body: block([identified]) + '\n<!-- attempt-claim:g1:review -->',
      },
      { ...review, id: 4, body: body + '\n<!-- attempt-claim:g2:review -->' },
    ]);
    const current = assessAcceptance(history, review.commit_id, [check])[0]!;
    expect(current.rows.find((r) => r.id === identified.id)).toMatchObject({
      status: 'unknown',
      carriedForward: true,
      checkId: undefined,
    });
  }
});

it('keeps deployment acceptance unknown even when a review claims it passed', () => {
  for (const status of ['passed', 'unknown', 'failed']) {
    const history = acceptanceHistory([
      {
        ...review,
        body:
          block([
            { ...identified, check: undefined, scope: 'deployment', status },
          ]) + '\n<!-- attempt-claim:g1:review -->',
      },
    ]);
    expect(
      assessAcceptance(history, review.commit_id, [check])[0]?.rows[0]?.status,
    ).toBe(status === 'failed' ? 'failed' : 'unknown');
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
