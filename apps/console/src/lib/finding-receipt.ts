import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
const findingsSchema = z
  .array(
    z.strictObject({
      id: z.string().regex(/^finding:[1-9][0-9]{0,8}$/u),
      invariant: text(240),
      reproducer: text(500),
      disposition: z.enum(['blocking', 'follow-up', 'resolved']),
      classification: z.enum([
        'initial',
        'prior-unfixed',
        'delta-introduced',
        'previously-reviewed',
      ]),
      evidence: text(500),
    }),
  )
  .max(64);
export type FindingReceipt = z.infer<typeof findingsSchema>;

/** Absent is legacy, null is malformed, and [] is an explicit empty receipt. */
export function readFindingReceipt(
  body: string,
): FindingReceipt | null | undefined {
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const starts = lines.flatMap((line, index) =>
    line.trim().startsWith('```lcars-findings') ? [index] : [],
  );
  const start = starts[0];
  if (start === undefined) return undefined;
  const end = lines.findIndex(
    (line, index) => index > start && line.trim() === '```',
  );
  if (starts.length !== 1 || lines[start] !== '```lcars-findings' || end < 0)
    return null;
  try {
    const rows = findingsSchema.parse(
      JSON.parse(lines.slice(start + 1, end).join('\n')),
    );
    return new Set(rows.map((row) => row.id)).size === rows.length
      ? rows
      : null;
  } catch {
    return null;
  }
}

interface Review {
  user: { login: string } | null;
  state: string;
  body?: string | null;
  commit_id: string | null;
}

/** Only marked verdicts from the reviewer identity establish prior IDs.
 * Invalid trusted history must not turn into an empty set. */
export function missingFindingIds(
  reviews: Review[],
  current: FindingReceipt,
): string[] {
  const ids = new Set(current.map((row) => row.id));
  const missing = new Set<string>();
  for (const review of reviews) {
    if (
      review.user?.login !== REVIEWER_BOT_LOGIN ||
      !review.commit_id ||
      !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state) ||
      !review.body?.includes('<!-- attempt-claim:')
    )
      continue;
    const rows = readFindingReceipt(review.body);
    if (rows === null) throw new Error('Invalid trusted finding history');
    for (const row of rows ?? []) if (!ids.has(row.id)) missing.add(row.id);
  }
  return [...missing].sort();
}
