import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

import { readFindingReceipt } from './finding-receipt';

const text = (max: number) => z.string().trim().min(1).max(max);
const manifestSchema = z.strictObject({
  head: z.string().regex(/^[a-f0-9]{40}$/u),
  cases: z
    .array(
      z.strictObject({
        findingId: z.string().regex(/^finding:[1-9][0-9]{0,8}$/u),
        requirementId: text(64),
        test: text(240),
        assertion: text(500),
        check: text(120),
        checkId: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(64),
});
const requirementSchema = z.object({
  id: text(64),
  scope: z.enum(['source', 'ci', 'deployment']),
  status: z.string(),
  check: z.string().optional(),
  carriedForward: z.boolean().optional(),
});

export function readRegressionCoverage(body: string) {
  const lines = body.replaceAll('\r\n', '\n').split('\n');
  const starts = lines.flatMap((line, i) =>
    line.trim().startsWith('```lcars-coverage') ? [i] : [],
  );
  const start = starts[0];
  if (start === undefined) return undefined;
  const end = lines.findIndex((line, i) => i > start && line.trim() === '```');
  if (starts.length !== 1 || lines[start] !== '```lcars-coverage' || end < 0)
    return null;
  try {
    return manifestSchema.parse(
      JSON.parse(lines.slice(start + 1, end).join('\n')),
    );
  } catch {
    return null;
  }
}

interface Review {
  id: number;
  commit_id: string | null;
  state: string;
  user: { login: string } | null;
  body?: string | null;
}
interface Check {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { slug?: string } | null;
}
export interface VerifiedRegressionCoverage {
  head: string;
  review: number;
  findings: string[];
  checks: number[];
  assertions: number;
}

/** Semantic coverage is an explicit trusted reviewer attestation. Passing
 * checks merely validate its execution evidence; they never infer coverage. */
export function assessRegressionCoverage(input: {
  reviews: Review[];
  head: string;
  checks: Check[];
  current?: { id: number; commit: string; stale: boolean; rows: unknown[] };
}): {
  requiresRegression: boolean;
  reason: string;
  receipt?: VerifiedRegressionCoverage;
} {
  const trusted = input.reviews.filter(
    (review) =>
      review.user?.login === REVIEWER_BOT_LOGIN &&
      review.commit_id &&
      review.body?.includes('<!-- attempt-claim:') &&
      ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state),
  );
  const corrected = new Set<string>();
  let unknownHistory = false;
  for (const review of trusted.filter(
    (review) => review.id !== input.current?.id,
  )) {
    const rows = readFindingReceipt(review.body ?? '');
    if (rows === null || (rows === undefined && review.state !== 'APPROVED'))
      unknownHistory = true;
    for (const row of rows ?? [])
      if (row.disposition === 'blocking') corrected.add(row.id);
  }
  const refuse = (reason: string) => ({
    requiresRegression: corrected.size > 0 || unknownHistory,
    reason,
  });
  if (unknownHistory) return refuse('unknown-finding-history');
  if (!corrected.size) return refuse('no-identified-corrections');
  const current = input.current;
  const approval = trusted.find(
    (review) =>
      review.id === current?.id &&
      review.state === 'APPROVED' &&
      review.commit_id === input.head,
  );
  if (!current || current.stale || current.commit !== input.head || !approval)
    return refuse('no-current-approval');
  const resolved = readFindingReceipt(approval.body ?? '');
  if (
    !resolved ||
    [...corrected].some(
      (id) =>
        !resolved.some(
          (row) => row.id === id && row.disposition === 'resolved',
        ),
    )
  )
    return refuse('unresolved-findings');
  const manifest = readRegressionCoverage(approval.body ?? '');
  if (!manifest || manifest.head !== input.head)
    return refuse('missing-or-stale-manifest');
  if (
    [...corrected].some(
      (id) => !manifest.cases.some((test) => test.findingId === id),
    )
  )
    return refuse('incomplete-finding-coverage');
  for (const test of manifest.cases) {
    if (!corrected.has(test.findingId))
      return refuse('unknown-covered-finding');
    const matches = current.rows.flatMap((row) => {
      const parsed = requirementSchema.safeParse(row);
      return parsed.success && parsed.data.id === test.requirementId
        ? [parsed.data]
        : [];
    });
    const criterion = matches.length === 1 ? matches[0] : undefined;
    if (
      !criterion ||
      criterion.carriedForward ||
      criterion.status !== 'passed' ||
      criterion.scope === 'deployment' ||
      (criterion.scope === 'ci' && criterion.check !== test.check)
    )
      return refuse('unproven-requirement');
    const checks = input.checks.filter(
      (check) =>
        check.name === test.check &&
        check.head_sha === input.head &&
        check.app?.slug === 'github-actions',
    );
    const check = checks.length === 1 ? checks[0] : undefined;
    if (
      !check ||
      check.id !== test.checkId ||
      check.status !== 'completed' ||
      check.conclusion !== 'success'
    )
      return refuse('unproven-check');
  }
  return {
    requiresRegression: true,
    reason: 'all-findings-proven',
    receipt: {
      head: input.head,
      review: approval.id,
      findings: [...corrected].sort(),
      checks: [...new Set(manifest.cases.map((test) => test.checkId))].sort(
        (a, b) => a - b,
      ),
      assertions: manifest.cases.length,
    },
  };
}
