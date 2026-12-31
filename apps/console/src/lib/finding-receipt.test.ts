import { describe, expect, it } from 'vitest';

import { missingFindingIds, readFindingReceipt } from './finding-receipt';

const row = {
  id: 'finding:1',
  invariant: 'A canceled run cannot publish',
  reproducer: 'Cancel the active run, then deliver its delayed completion',
  disposition: 'blocking',
  classification: 'initial',
  evidence: 'The completion path omits the ownership fence',
} as const;
const body = (rows: unknown) =>
  '```lcars-findings\n' + JSON.stringify(rows) + '\n```';
const review = (text: string) => ({
  user: { login: 'agent-lcars-reviewer[bot]' },
  state: 'CHANGES_REQUESTED',
  commit_id: 'a'.repeat(40),
  body: text + '\n<!-- attempt-claim:g1:repo#1/r1 -->',
});

describe('finding receipts', () => {
  it('distinguishes legacy absence, explicit empty and malformed evidence', () => {
    expect(readFindingReceipt('Reviewed')).toBeUndefined();
    expect(readFindingReceipt(body([]))).toEqual([]);
    expect(readFindingReceipt('```lcars-findings\nno-json\n```')).toBeNull();
    expect(readFindingReceipt(body([row]) + '\n' + body([]))).toBeNull();
  });
  it.each([
    { ...row, id: 'finding:0' },
    { ...row, id: 'new-id' },
    { ...row, reproducer: '' },
    { ...row, invariant: 'x'.repeat(241) },
    { ...row, disposition: 'approved' },
    { ...row, classification: 'new' },
    { ...row, secret: 'extra field' },
  ])('rejects invalid row %#', (candidate) => {
    expect(readFindingReceipt(body([candidate]))).toBeNull();
  });
  it('rejects duplicate IDs and overflow', () => {
    expect(readFindingReceipt(body([row, row]))).toBeNull();
    expect(
      readFindingReceipt(
        body(
          Array.from({ length: 65 }, (_, i) => ({
            ...row,
            id: `finding:${i + 1}`,
          })),
        ),
      ),
    ).toBeNull();
  });
  it('retains root-cause identity when lines, wording and disposition change', () => {
    const fixed = {
      ...row,
      invariant: 'The active owner alone can publish',
      disposition: 'resolved',
      classification: 'prior-unfixed',
      evidence: 'The exact run identity is rechecked before publication',
    } as const;
    const current = readFindingReceipt(body([fixed]));
    expect(current).toEqual([fixed]);
    expect(missingFindingIds([review(body([row]))], current!)).toEqual([]);
    expect(missingFindingIds([review(body([row]))], [])).toEqual(['finding:1']);
  });
  it('retains resolved and dismissed identities across the complete history', () => {
    expect(
      missingFindingIds(
        [
          {
            ...review(body([{ ...row, disposition: 'resolved' }])),
            state: 'DISMISSED',
          },
          review('Legacy'),
          review(body([{ ...row, id: 'finding:2' }])),
        ],
        [],
      ),
    ).toEqual(['finding:1', 'finding:2']);
  });
  it('does not trust pending, unmarked, human or foreign-bot records', () => {
    const trusted = review(body([row]));
    expect(
      missingFindingIds(
        [
          { ...trusted, state: 'PENDING' },
          { ...trusted, commit_id: null },
          { ...trusted, user: { login: 'jlapenna' } },
          { ...trusted, user: { login: 'agent-lcars[bot]' } },
          { ...trusted, body: body([row]) },
        ],
        [],
      ),
    ).toEqual([]);
  });
  it('does not turn invalid trusted history into zero findings', () => {
    expect(() =>
      missingFindingIds([review('```lcars-findings\ninvalid\n```')], []),
    ).toThrow('Invalid trusted finding history');
  });
});
