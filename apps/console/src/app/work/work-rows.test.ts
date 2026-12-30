import type { ItemView } from '@agent-lcars/work/derive';
import { expect, it } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import { queueEntry } from './work-queue';
import { anchorRow, byActivity, nativeRow, preview } from './work-rows';

const item: ItemView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'parked',
  spec: {
    title: 'Review storage',
    description: 'Which option fits?',
    pipeline: 'claude',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'user:jlapenna', channel: 'api' },
  createdAt: '2026-08-26T10:00:00.000Z',
  updatedAt: '2026-08-26T10:05:00.000Z',
  runs: [],
  sessions: [],
};

function withResult(
  state: ItemView['state'],
  message: string,
  summary = 'park',
): ItemView {
  return {
    ...item,
    state,
    runs: [
      {
        runId: 'r1',
        state: 'done',
        pipeline: 'claude',
        priority: 'normal',
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        result: { summary, message },
      } as ItemView['runs'][number],
    ],
  };
}

const pull = {
  kind: 'pr',
  number: 7,
  title: 'Add storage',
  updatedAt: '2026-08-26T10:00:00.000Z',
  actionTypes: ['run-failed'],
} as ActionItem;

it('previews prose and drops commands, links and markup', () => {
  expect(
    preview('## Result\n\n**Done.** See [the PR](https://x.test/1).'),
  ).toBe('Result Done. See the PR.');
  expect(
    ['/review', 'https://github.com/o/r/pull/2', '---', ''].map(preview),
  ).toEqual([undefined, undefined, undefined, undefined]);
});

it('keeps report cells and prose without table rules or hidden comments', () => {
  expect(
    preview(
      '# Backup capacity\n\n| Volume | Used |\n| --- | ---: |\n| Snapshots | **41%** |\n\nStable. <!-- agent-lcars:console-reply -->',
    ),
  ).toBe('Backup capacity Volume Used Snapshots 41% Stable.');
  expect(
    preview('<!-- earlier\ncontext -->See `a | b` and `<!-- marker -->`.'),
  ).toBe('See a | b and <!-- marker -->.');
  expect(preview('one<!-- hidden -->two')).toBe('one two');
  expect(preview('Result <!<!-- hidden -->-- end')).toBe('Result <! -- end');
  expect(preview('Done. <!-- ' + 'hidden '.repeat(300) + '-->')).toBe('Done.');
});

it('keeps identifiers, code and globs as written', () => {
  expect(preview('Rename `foo_bar` to `foobar`?')).toBe(
    'Rename foo_bar to foobar?',
  );
  expect(preview('Set max_retries in **`*.config.ts`** under /tmp/*.d')).toBe(
    'Set max_retries in *.config.ts under /tmp/*.d',
  );
  expect(preview('> - [x] _Checked_ [the PR](https://example.org/pr)')).toBe(
    '☑ Checked the PR',
  );
  expect(preview('**Done** after 2 * 3 runs, ~~not~~ *really*.')).toBe(
    'Done after 2 * 3 runs, not really.',
  );
  // Without a matched pair around words, the characters are text.
  for (const text of [
    'Rename _id to id?',
    'Rename _id to _name?',
    'Call __init__ with *args and **kwargs?',
    'Is 5*3*2 right, or a * b * c?',
    'Use ` or ~ as the delimiter?',
    'Keep snake_case_names and /tmp/*.d and /var/*.log?',
  ])
    expect(preview(text)).toBe(text);
});

it('reads only the start of a long message', () => {
  // Unbounded, the link pattern is quadratic on this input and times out.
  expect(preview('['.repeat(200_000))).toBeUndefined();
  expect(preview('word '.repeat(50_000))).toHaveLength(240);
});

it('omits the code fence language from a parked decision headline', () => {
  const message = 'Use this value?\n```json\n42\n```';
  expect(nativeRow(queueEntry(withResult('parked', message))).lead).toBe(
    'Use this value? 42',
  );
});

it('leads a parked row with its question and a failed row with its task', () => {
  expect(
    nativeRow(queueEntry(withResult('parked', 'Firestore or GitHub?'))),
  ).toMatchObject({
    tier: 'review',
    lead: 'Firestore or GitHub?',
    title: 'Review storage',
    action: 'Answer',
  });
  const failed = nativeRow(queueEntry(withResult('failed', 'Let me look.')));
  expect(failed).toMatchObject({ preview: 'Let me look.', action: 'Review' });
  expect(failed.lead).toBeUndefined();
});

it("never previews the person's reply on running work", () => {
  const running: ItemView = {
    ...withResult('running', 'Earlier question?'),
  };
  running.runs[0] = { ...running.runs[0], reply: 'Use Firestore.' };
  const row = nativeRow(queueEntry(running));
  expect(row).toMatchObject({ tier: 'active', live: true });
  expect(row.preview).toBeUndefined();
});

it('gives quiet rows a state and no action', () => {
  const report = nativeRow(
    queueEntry(withResult('done', '# Weekly report', 'report')),
  );
  expect(report).toMatchObject({ tier: 'finished', state: 'Report' });
  expect(report.preview).toBeUndefined();
  expect(report.action).toBeUndefined();
  expect(
    nativeRow(queueEntry(withResult('done', 'Merged the fix.', 'done'))),
  ).toMatchObject({ state: 'Completed', preview: 'Merged the fix.' });
});

it('names the failed check on a pull request that needs review', () => {
  expect(
    anchorRow({
      id: 'o/r#7',
      review: true,
      live: false,
      item: {
        ...pull,
        failingChecks: [{ name: 'Verify' }, { name: 'E2E' }],
        lastCommentBody: '/review',
      } as ActionItem,
    }),
  ).toMatchObject({
    tier: 'review',
    state: 'Run failed',
    lead: '2 checks failed: Verify and 1 more',
    action: 'Review',
  });
});

it('states what an in-progress pull request is waiting on', () => {
  const row = (live: boolean, over: Partial<ActionItem> = {}) =>
    anchorRow({
      id: 'o/r#7',
      review: false,
      live,
      item: { ...pull, lastCommentBody: '/review', ...over } as ActionItem,
    });
  expect(row(true).state).toBe('Agent working');
  expect(row(false, { draft: true }).state).toBe('Draft');
  expect(row(false, { ciRunning: true }).state).toBe('Checks running');
  expect(row(false)).toMatchObject({ state: 'Open', tier: 'active' });
  expect(row(false).preview).toBeUndefined();
  // A merge hold is In progress with no action control: nobody is asked.
  const held = row(false, { ciRunning: true, actionTypes: ['blocked'] });
  expect(held).toMatchObject({ state: 'Blocked', tier: 'active' });
  expect(held.action).toBeUndefined();
});

it('sorts running work above idle pull requests, then by recency', () => {
  const rows = [
    { id: 'old', live: false, updated: '2026-08-01' },
    { id: 'new', live: false, updated: '2026-08-20' },
    { id: 'live', live: true, updated: '2026-07-01' },
  ].map((row) => ({ ...row, tier: 'active', state: '', title: '' }) as never);
  expect(rows.sort(byActivity).map((row: { id: string }) => row.id)).toEqual([
    'live',
    'new',
    'old',
  ]);
});

it('says when a scheduled task starts until that time comes', () => {
  const scheduled = (startAt: string) => {
    const base = withResult('running', '');
    return nativeRow(
      queueEntry({
        ...base,
        runs: [
          {
            ...base.runs[0]!,
            state: 'running',
            result: undefined,
            startAt,
            queue: { state: 'queued' },
          },
        ],
      }),
    );
  };
  expect(scheduled('2099-12-28T17:47:00.000Z')).toMatchObject({
    state: 'Scheduled',
    startAt: '2099-12-28T17:47:00.000Z',
    live: false,
  });
  expect(scheduled('2020-01-01T00:00:00.000Z')).toMatchObject({
    state: 'Queued',
    live: true,
  });
});
