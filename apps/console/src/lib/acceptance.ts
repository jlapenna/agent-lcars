import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
const criteria = z
  .array(
    z.strictObject({
      criterion: text(240),
      status: z.enum(['passed', 'failed', 'unknown']),
      evidence: text(500),
      check: text(120).optional(),
    }),
  )
  .min(1)
  .max(12);

export function readAcceptance(body: string) {
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const starts = lines.flatMap((line, i) =>
    line.trim().startsWith('```lcars-acceptance') ? [i] : [],
  );
  const start = starts[0];
  if (start === undefined) return undefined;
  const end = lines.findIndex((line, i) => i > start && line.trim() === '```');
  if (
    starts.length !== 1 ||
    lines[start]?.trim() !== '```lcars-acceptance' ||
    end < 0
  )
    return null;
  try {
    const rows = criteria.parse(
      JSON.parse(lines.slice(start + 1, end).join('\n')),
    );
    return new Set(rows.map((r) => r.criterion)).size === rows.length
      ? rows
      : null;
  } catch {
    return null;
  }
}

interface Review {
  id: number;
  state: string;
  body?: string | null;
  user: { login: string } | null;
  commit_id: string | null;
}
interface Check {
  name: string;
  head_sha: string;
  app: { slug?: string } | null;
  conclusion: string | null;
  id: number;
}

export function acceptanceHistory(reviews: Review[]) {
  return reviews
    .flatMap((review) => {
      if (
        review.user?.login !== REVIEWER_BOT_LOGIN ||
        !review.commit_id ||
        !review.body?.includes('<!-- attempt-claim:') ||
        !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)
      )
        return [];
      return [
        {
          id: review.id,
          commit: review.commit_id,
          dismissed: review.state === 'DISMISSED',
          rows: readAcceptance(review.body) ?? [],
        },
      ];
    })
    .reverse();
}

export function assessAcceptance(
  history: ReturnType<typeof acceptanceHistory>,
  head: string,
  checks: Check[],
) {
  return history.map((review, i) => {
    const stale = i !== 0 || review.dismissed || review.commit !== head;
    const rows = review.rows.map((row) => {
      const matches = row.check
        ? checks.filter(
            (c) =>
              c.name === row.check &&
              c.head_sha === head &&
              c.app?.slug === 'github-actions',
          )
        : [];
      const check = matches.length === 1 ? matches[0] : undefined;
      let status = row.status;
      if (row.check && status !== 'failed') {
        const outcome = check?.conclusion;
        status =
          outcome === 'success'
            ? 'passed'
            : outcome === 'failure' || outcome === 'timed_out'
              ? 'failed'
              : 'unknown';
      }
      return {
        ...row,
        status: stale ? 'stale' : status,
        checkId: stale ? undefined : check?.id,
      };
    });
    return { ...review, stale, rows };
  });
}
