import { expect, it } from 'vitest';

import { reviewBudgetAt } from './review-budget';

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
