import { expect, it } from 'vitest';

import type { Run } from './model';
import {
  cancelRefundsReviewCharge,
  REVIEW_CHARGES_MAX,
  reviewBudgetAt,
  reviewBudgetWindowAt,
  reviewChargesAfter,
  reviewClaimsAfter,
  reviewClaimsAt,
  reviewRefund,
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

it('refunds a charged claim once, into its own still-current window, never below zero', () => {
  const now = '2026-12-12T20:23:00.000Z';
  const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
  const charges = { hour, runIds: ['a/r1', 'b/r1'] };
  expect(
    reviewRefund({ budget: { hour, rounds: 6 }, charges, runId: 'a/r1', now }),
  ).toEqual({
    budget: { hour, rounds: 4 },
    charges: { hour, runIds: ['b/r1'] },
  });
  // Applying the refund removes the record, so a retry refunds nothing.
  expect(
    reviewRefund({
      budget: { hour, rounds: 4 },
      charges: { hour, runIds: ['b/r1'] },
      runId: 'a/r1',
      now,
    }),
  ).toBeUndefined();
  expect(
    reviewRefund({ budget: { hour, rounds: 1 }, charges, runId: 'a/r1', now }),
  ).toMatchObject({ budget: { hour, rounds: 0 } });
  // A past window has already refilled; its charge is never refunded.
  const later = '2026-12-12T21:01:00.000Z';
  expect(
    reviewRefund({
      budget: { hour, rounds: 6 },
      charges,
      runId: 'a/r1',
      now: later,
    }),
  ).toBeUndefined();
  expect(
    reviewRefund({
      budget: { hour: hour + 1, rounds: 6 },
      charges,
      runId: 'a/r1',
      now: later,
    }),
  ).toBeUndefined();
  // Unreadable state withholds the refund.
  expect(
    reviewRefund({ budget: { hour }, charges, runId: 'a/r1', now }),
  ).toBeUndefined();
  expect(
    reviewRefund({
      budget: { hour, rounds: 6 },
      charges: { hour, runIds: 'a/r1' },
      runId: 'a/r1',
      now,
    }),
  ).toBeUndefined();
});

it('records charges per window and stops recording when the record is full', () => {
  const now = '2026-12-12T20:23:00.000Z';
  const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
  expect(reviewChargesAfter(undefined, now, 'a/r1')).toEqual({
    hour,
    runIds: ['a/r1'],
  });
  expect(
    reviewChargesAfter({ hour: hour - 1, runIds: ['old/r1'] }, now, 'a/r1'),
  ).toEqual({ hour, runIds: ['a/r1'] });
  expect(reviewChargesAfter({ hour, runIds: ['a/r1'] }, now, 'a/r1')).toEqual({
    hour,
    runIds: ['a/r1'],
  });
  const full = Array.from({ length: REVIEW_CHARGES_MAX }, (_, i) => `x/r${i}`);
  expect(
    reviewChargesAfter({ hour, runIds: full }, now, 'a/r1'),
  ).toBeUndefined();
});

it('refunds only a claimed review canceled before its provider started', () => {
  const claimed = {
    runId: 'a/r1',
    state: 'running',
    params: { mode: 'review' },
    queue: { state: 'claimed', claimedAt: '2026-12-12T20:05:00.000Z' },
  } as unknown as Run;
  const canceled = { ...claimed, state: 'canceled' } as Run;
  expect(cancelRefundsReviewCharge(claimed, canceled)).toBe(true);
  const started = {
    ...claimed,
    queue: {
      ...claimed.queue!,
      providerProcessStartedAt: '2026-12-12T20:06:00.000Z',
    },
  } as Run;
  expect(
    cancelRefundsReviewCharge(started, { ...started, state: 'canceled' }),
  ).toBe(false);
  expect(
    cancelRefundsReviewCharge(claimed, { ...claimed, state: 'lost' } as Run),
  ).toBe(false);
  expect(
    cancelRefundsReviewCharge(
      { ...claimed, params: { mode: 'implement' } } as Run,
      { ...canceled, params: { mode: 'implement' } } as Run,
    ),
  ).toBe(false);
  const queued = { ...claimed, queue: { state: 'queued' } } as Run;
  expect(
    cancelRefundsReviewCharge(queued, { ...queued, state: 'canceled' }),
  ).toBe(false);
  expect(cancelRefundsReviewCharge(canceled, canceled)).toBe(false);
});
