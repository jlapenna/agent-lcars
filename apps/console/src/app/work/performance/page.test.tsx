import { text } from 'node:stream/consumers';

import { MantineProvider } from '@mantine/core';
import { within } from '@testing-library/react';
import { prerenderToNodeStream } from 'react-dom/static';
import { expect, it, vi } from 'vitest';

import type { FailureGroup } from '@/lib/factory';

import type { ConsolePageSpec } from '../../console-page';
import { metrics, week } from './metrics';
import Page from './page';

vi.mock('../../console-page', () => ({
  consolePage: (spec: ConsolePageSpec<object>) => async (route: object) =>
    (
      await spec.render({
        route,
        session: { user: { isAdmin: true }, expires: '' },
      })
    ).body,
}));
vi.mock('@/lib/console-views', () => ({ loadPerformance: () => sample }));

const now = Date.parse('2026-04-15T12:00:00Z');
const group: FailureGroup = {
  kind: 'group',
  at: new Date(now).toISOString(),
  members: ['a', 'b'],
  family: 'job',
  summary: 'failure',
  signature: 'same',
  state: 'recovered',
  retries: [],
  succeeded: 2,
  diagnosis: { cause: 'application', recommendation: 'fix', transient: false },
};
const rows = [group, { ...group, at: new Date(now - week).toISOString() }];
const sample = {
  rows,
  current: metrics(rows, [], now),
  previous: metrics(rows, [], now - week),
  receiptWindow: {
    records: 2,
    listed: 2,
    from: new Date(now - 2 * week).toISOString(),
    until: group.at,
  },
};

it('explains why a match only in the previous week counts as recurring', async () => {
  const { prelude } = await prerenderToNodeStream(
    <MantineProvider>{await Page({})}</MantineProvider>,
  );
  const body = document.createElement('div');
  body.innerHTML = await text(prelude);
  const page = within(body);
  const row = page.getByRole('row', { name: /Recurring defects/ });
  const [current, previous] = within(row).getAllByRole('cell');
  expect(within(current).getByText('100%')).toBeDefined();
  expect(within(previous).getByText('0%')).toBeDefined();
  expect(page.getByText(/Recurrence counts/)).toHaveTextContent(
    /Recurrence.*earlier UTC days in the 14-day window/,
  );
});
