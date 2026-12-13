import { z } from 'zod';

export const REVIEW_ROUNDS_PER_CLAIM = 2;
export const DEFAULT_REVIEW_ROUNDS_PER_HOUR = 6;

const budgetSchema = z.strictObject({
  hour: z.number().int().nonnegative(),
  rounds: z.number().int().nonnegative(),
});

/** An unreadable or future budget cannot authorize spending. */
export function reviewBudgetAt(raw: unknown, now: string, limit: number) {
  const hour = Math.floor(Date.parse(now) / 3_600_000);
  if (!Number.isSafeInteger(hour) || hour < 0) return undefined;
  const parsed = budgetSchema.safeParse(raw ?? { hour, rounds: 0 });
  if (!parsed.success || parsed.data.hour > hour) return undefined;
  const rounds = parsed.data.hour === hour ? parsed.data.rounds : 0;
  return { hour, rounds, remaining: Math.max(0, limit - rounds) };
}
