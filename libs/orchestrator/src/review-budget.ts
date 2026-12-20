import { z } from 'zod';

import { isLive, type Run, RUN_ID_MAX_LENGTH } from './model';

export const REVIEW_ROUNDS_PER_CLAIM = 2;
export const DEFAULT_REVIEW_ROUNDS_PER_HOUR = 6;

const budgetSchema = z.strictObject({
  hour: z.number().int().nonnegative(),
  rounds: z.number().int().nonnegative(),
});

/** Providers that claimed a review in one UTC hour. A document separate from
 * the strict hourly allowance, so a revision that does not know it never
 * reads it. */
const claimsSchema = z.strictObject({
  hour: z.number().int().nonnegative(),
  pipelines: z.array(z.string().min(1).max(128)).max(64),
});

/** The current budget window, as the stall reroute and backlog metrics see it. */
export interface ReviewBudgetWindow {
  /** Start of the current UTC hour. */
  readonly startedAt: string;
  /** Providers that have claimed a review in this window. */
  readonly claimedPipelines: readonly string[];
  /** The allowance cannot fund another claim in this window. */
  readonly exhausted: boolean;
  /** The allowance itself could not be read. Claims fail closed, so no
   * provider can claim and the claim record proves nothing about a lane. */
  readonly unreadable?: true;
}

function utcHour(now: string): number | undefined {
  const hour = Math.floor(Date.parse(now) / 3_600_000);
  return Number.isSafeInteger(hour) && hour >= 0 ? hour : undefined;
}

/** An unreadable or future budget cannot authorize spending. */
export function reviewBudgetAt(raw: unknown, now: string, limit: number) {
  const hour = utcHour(now);
  if (hour === undefined) return undefined;
  const parsed = budgetSchema.safeParse(raw ?? { hour, rounds: 0 });
  if (!parsed.success || parsed.data.hour > hour) return undefined;
  const rounds = parsed.data.hour === hour ? parsed.data.rounds : 0;
  return { hour, rounds, remaining: Math.max(0, limit - rounds) };
}

/** Providers that claimed a review in the current window. A missing,
 * unreadable or other-hour record means none: it can only allow a reroute. */
export function reviewClaimsAt(raw: unknown, now: string): string[] {
  const hour = utcHour(now);
  const parsed = claimsSchema.safeParse(raw);
  return hour !== undefined && parsed.success && parsed.data.hour === hour
    ? [...parsed.data.pipelines]
    : [];
}

/** The claim record after `pipeline` claims a review at `now`. */
export function reviewClaimsAfter(
  raw: unknown,
  now: string,
  pipeline: string,
): { hour: number; pipelines: string[] } | undefined {
  const hour = utcHour(now);
  if (hour === undefined) return undefined;
  const pipelines = reviewClaimsAt(raw, now);
  return {
    hour,
    pipelines: pipelines.includes(pipeline)
      ? pipelines
      : [...pipelines, pipeline],
  };
}

/** An unreadable budget counts as exhausted, as it does for claims. */
export function reviewBudgetWindowAt(input: {
  budget: unknown;
  claims: unknown;
  now: string;
  limit: number;
}): ReviewBudgetWindow | undefined {
  const hour = utcHour(input.now);
  if (hour === undefined) return undefined;
  const budget = reviewBudgetAt(input.budget, input.now, input.limit);
  return {
    startedAt: new Date(hour * 3_600_000).toISOString(),
    claimedPipelines: reviewClaimsAt(input.claims, input.now),
    exhausted: (budget?.remaining ?? 0) < REVIEW_ROUNDS_PER_CLAIM,
    ...(budget === undefined ? { unreadable: true as const } : {}),
  };
}

/** Most charged claims one window records. Production funds ten claims an
 * hour; a fuller record leaves later claims charged without a refund path. */
export const REVIEW_CHARGES_MAX = 256;

/** Review claims charged to one UTC hour's allowance, by run id. Beside the
 * strict hourly allowance, like the claim record, so a revision that does not
 * know it never reads it. Presence is the only proof a refund may use. */
const chargesSchema = z.strictObject({
  hour: z.number().int().nonnegative(),
  runIds: z
    .array(z.string().min(1).max(RUN_ID_MAX_LENGTH))
    .max(REVIEW_CHARGES_MAX),
});

/** Run ids charged in the current window. A missing, unreadable or
 * other-hour record means none: it can only withhold a refund. */
function reviewChargesAt(raw: unknown, now: string): string[] {
  const hour = utcHour(now);
  const parsed = chargesSchema.safeParse(raw);
  return hour !== undefined && parsed.success && parsed.data.hour === hour
    ? [...parsed.data.runIds]
    : [];
}

/** The charge record after `runId` is charged at `now`; undefined when the
 * record is full, so that claim simply keeps its charge. */
export function reviewChargesAfter(
  raw: unknown,
  now: string,
  runId: string,
): { hour: number; runIds: string[] } | undefined {
  const hour = utcHour(now);
  if (hour === undefined) return undefined;
  const runIds = reviewChargesAt(raw, now);
  if (runIds.includes(runId)) return { hour, runIds };
  if (runIds.length >= REVIEW_CHARGES_MAX) return undefined;
  return { hour, runIds: [...runIds, runId] };
}

/** Gives a claim's rounds back to the window it was charged to, once. Only a
 * claim recorded in the current window's charges is refunded, and the refund
 * removes it, so a retry finds nothing to refund. A past window already
 * refilled, so its charge is never refunded; rounds never go below zero. */
export function reviewRefund(input: {
  budget: unknown;
  charges: unknown;
  runId: string;
  now: string;
}):
  | {
      budget: { hour: number; rounds: number };
      charges: { hour: number; runIds: string[] };
    }
  | undefined {
  const hour = utcHour(input.now);
  if (hour === undefined) return undefined;
  const runIds = reviewChargesAt(input.charges, input.now);
  if (!runIds.includes(input.runId)) return undefined;
  const budget = budgetSchema.safeParse(input.budget);
  if (!budget.success || budget.data.hour !== hour) return undefined;
  return {
    budget: {
      hour,
      rounds: Math.max(0, budget.data.rounds - REVIEW_ROUNDS_PER_CLAIM),
    },
    charges: {
      hour,
      runIds: runIds.filter((runId) => runId !== input.runId),
    },
  };
}

/** A claimed review canceled before its provider process started: no model
 * ran, so the rounds its claim reserved may be refunded. A review that
 * started keeps its charge, as do lost, failed and timed-out claims. */
export function cancelRefundsReviewCharge(
  before: Run,
  after: Run | undefined,
): boolean {
  return (
    isLive(before.state) &&
    before.params?.['mode'] === 'review' &&
    before.queue?.state === 'claimed' &&
    before.queue.providerProcessStartedAt === undefined &&
    after?.runId === before.runId &&
    after.state === 'canceled'
  );
}
