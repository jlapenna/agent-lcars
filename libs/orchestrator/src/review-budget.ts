import { z } from 'zod';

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
