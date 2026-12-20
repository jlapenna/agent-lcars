import { expect, it } from 'vitest';

import {
  reviewBudgetAt,
  reviewBudgetWindowAt,
  reviewClaimsAfter,
  reviewClaimsAt,
} from './review-budget';

it('carries reservations only for the current UTC window and fails closed on bad state', () => {
  const now = '2026-12-12T20:23:00.000Z';
  const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
  expect(reviewBudgetAt(undefined, now, 6)).toEqual({
    hour,
    rounds: 0,
    remaining: 6,
  });
  expect(reviewBudgetAt({ hour, rounds: 4 }, now, 6)?.remaining).toBe(2);
  expect(reviewBudgetAt({ hour: hour - 1, rounds: 6 }, now, 6)?.remaining).toBe(
    6,
  );
  expect(reviewBudgetAt({ hour: hour + 1, rounds: 0 }, now, 6)).toBeUndefined();
  expect(reviewBudgetAt({ hour, rounds: -1 }, now, 6)).toBeUndefined();
});

it('records the providers that claimed a review in the current window only', () => {
  const now = '2026-12-12T20:23:00.000Z';
  const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
  // A missing, malformed or other-hour record means no claims.
  expect(reviewClaimsAt(undefined, now)).toEqual([]);
  expect(reviewClaimsAt({ hour, pipelines: 'codex' }, now)).toEqual([]);
  expect(reviewClaimsAt({ hour: hour - 1, pipelines: ['codex'] }, now)).toEqual(
    [],
  );
  expect(reviewClaimsAt({ hour, pipelines: ['codex'] }, now)).toEqual([
    'codex',
  ]);
  expect(
    reviewClaimsAfter({ hour, pipelines: ['codex'] }, now, 'claude'),
  ).toEqual({ hour, pipelines: ['codex', 'claude'] });
  expect(
    reviewClaimsAfter({ hour, pipelines: ['codex'] }, now, 'codex'),
  ).toEqual({ hour, pipelines: ['codex'] });
  // The hour rolls over: the record restarts with the new claim.
  expect(
    reviewClaimsAfter({ hour: hour - 1, pipelines: ['codex'] }, now, 'agy'),
  ).toEqual({ hour, pipelines: ['agy'] });
});

it('reads the budget window, failing closed on an unreadable allowance', () => {
  const now = '2026-12-12T20:23:00.000Z';
  const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
  const window = (budget: unknown, claims?: unknown) =>
    reviewBudgetWindowAt({ budget, claims, now, limit: 20 });
  expect(window(undefined)).toEqual({
    startedAt: '2026-12-12T20:00:00.000Z',
    claimedPipelines: [],
    exhausted: false,
  });
  expect(window({ hour, rounds: 19 }, { hour, pipelines: ['codex'] })).toEqual({
    startedAt: '2026-12-12T20:00:00.000Z',
    claimedPipelines: ['codex'],
    exhausted: true,
  });
  expect(window({ hour, rounds: 'x' })).toMatchObject({
    exhausted: true,
    unreadable: true,
  });
  // A record from a later hour (clock skew) is unreadable too.
  expect(window({ hour: hour + 1, rounds: 0 })?.unreadable).toBe(true);
  expect(window({ hour, rounds: 0 })).not.toHaveProperty('unreadable');
});
