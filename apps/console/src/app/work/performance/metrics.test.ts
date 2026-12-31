import { expect, it } from 'vitest';

import type { Delivery, FailureGroup } from '@/lib/factory';

import { metrics } from './metrics';

const now = Date.parse('2026-12-24T00:00:00Z');
const delivery: Delivery = {
  kind: 'delivery',
  head: 'a'.repeat(40),
  repo: 'owner/project',
  number: 1,
  at: new Date(now).toISOString(),
  state: 'verified',
  first: true,
  interventions: 1,
  passed: 2,
  total: 2,
};
const group: FailureGroup = {
  kind: 'group',
  at: delivery.at,
  members: ['a', 'b'],
  family: 'job',
  summary: 'failure',
  signature: 'sig',
  state: 'recovered',
  retries: [],
  succeeded: 2,
  diagnosis: { cause: 'provider', recommendation: 'retry', transient: true },
};
it('joins only verified priced deliveries and compares earlier signatures', () => {
  const result = metrics(
    [
      delivery,
      { ...delivery, number: 2, passed: 1, first: false },
      group,
      { ...group, at: '2026-12-15T10:00:00Z' },
    ],
    [
      {
        key: 'owner/project#1',
        status: 'merged',
        reportedCostUsd: 2,
        estimatedCostUsd: 1,
        unpricedShares: 0,
        sessions: 1,
        url: 'https://github.com/owner/project/pull/1',
      },
    ],
    now,
  );
  expect(result).toMatchObject({
    cost: 3,
    priced: 1,
    coverage: 75,
    first: 50,
    interventions: 1,
    recurrence: 100,
    recovery: 100,
  });
});
it('keeps missing prices and empty denominators unknown', () => {
  expect(metrics([delivery], [], now).cost).toBeUndefined();
  expect(metrics([], [], now).coverage).toBeUndefined();
  expect(metrics([], [], now).recovery).toBeUndefined();
});

it('counts recurrence only from an earlier day with multiple failures', () => {
  const sameDay = { ...group, at: '2026-12-23T12:00:00.000Z' };
  expect(metrics([sameDay, group], [], now).recurrence).toBe(50);
  expect(
    metrics([group, { ...sameDay, members: ['single'] }], [], now).recurrence,
  ).toBe(0);
  expect(
    metrics([group, { ...group, signature: 'other' }], [], now).recurrence,
  ).toBe(0);
});
