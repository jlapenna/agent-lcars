import 'server-only';

import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { z } from 'zod';

import { dismissGithubReview } from './github-review-dismissal';

/** The fleet App LCARS reviewed as before the dedicated reviewer App. */
const LEGACY_LCARS_REVIEWER_LOGIN = 'agent-lcars[bot]';

const reviewSchema = z.object({
  id: z.number().int(),
  state: z.string(),
  commit_id: z.string().nullable(),
  user: z.object({ login: z.string() }).nullable(),
});

export type ReviewCompletionCheck =
  /** The verdict stands. */
  | { kind: 'verified' }
  /** The run approved a head it was not dispatched to review; the approval
   *  was withdrawn, as is one of the dispatched head after the pull request
   *  moved on. */
  | { kind: 'head-mismatch'; reviewedCommit: string | null };

/** GitHub could not answer; the completion should be retried. */
export class ReviewCompletionUnavailable extends Error {
  override readonly name = 'ReviewCompletionUnavailable';
}

/**
 * Checks a review run's verified review at completion, before it settles.
 *
 * Runners still publish their verdict themselves, so nothing earlier binds
 * the approval to the head the run was dispatched for. If a push lands while
 * the run works and its approval names the new head (the agent omitted
 * `commit_id`, or re-read the head), GitHub counts an approval of code nobody
 * reviewed, and its stale-review dismissal never fires because the approval
 * came after the push. Such an approval is withdrawn here and the run fails.
 *
 * An approval of the dispatched head also retires an older change request
 * from the fleet App. GitHub counts the two LCARS identities as separate
 * reviewers, so the dedicated reviewer's approval does not supersede it.
 */
export async function verifyReviewCompletion(input: {
  repo: string;
  number: number;
  reviewId: number;
  reviewHead: string;
  token: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}): Promise<ReviewCompletionCheck> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const url = `${input.apiBaseUrl ?? 'https://api.github.com'}/repos/${input.repo}/pulls/${input.number}`;
  const headers = {
    authorization: `Bearer ${input.token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
  };
  const read = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(`${url}${path}`, {
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => {
      throw new ReviewCompletionUnavailable(String(error));
    });
    if (!response.ok) {
      throw new ReviewCompletionUnavailable(
        `GitHub returned ${response.status} for ${path}`,
      );
    }
    return response.json().catch((error: unknown) => {
      throw new ReviewCompletionUnavailable(String(error));
    });
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new ReviewCompletionUnavailable(
        'GitHub returned an invalid review',
      );
    }
    return parsed.data;
  };

  const review = parse(reviewSchema, await read(`/reviews/${input.reviewId}`));
  // An approval of the dispatched head still must not outlive a push: GitHub
  // can count an approval of an older commit submitted after the push that
  // would have dismissed it. The recovery review then covers the new head.
  const currentHead =
    review.state === 'APPROVED' && review.commit_id === input.reviewHead
      ? parse(z.object({ head: z.object({ sha: z.string() }) }), await read(''))
          .head.sha
      : undefined;
  if (
    review.state === 'APPROVED' &&
    (review.commit_id !== input.reviewHead || currentHead !== input.reviewHead)
  ) {
    await dismissGithubReview(
      url,
      review.id,
      'This approval names a commit the review run was not dispatched to review.',
      headers,
      fetchImpl,
    ).catch((error: unknown) => {
      throw new ReviewCompletionUnavailable(String(error));
    });
    return { kind: 'head-mismatch', reviewedCommit: review.commit_id };
  }

  if (
    review.state === 'APPROVED' &&
    review.user?.login.toLowerCase() === REVIEWER_BOT_LOGIN
  ) {
    const reviews = parse(
      z.array(reviewSchema),
      await read('/reviews?per_page=100'),
    );
    const legacy = reviews
      .filter(
        (each) =>
          each.user?.login.toLowerCase() === LEGACY_LCARS_REVIEWER_LOGIN &&
          (each.state === 'APPROVED' ||
            each.state === 'CHANGES_REQUESTED' ||
            each.state === 'DISMISSED'),
      )
      .sort((left, right) => left.id - right.id)
      .at(-1);
    if (legacy?.state === 'CHANGES_REQUESTED') {
      await dismissGithubReview(
        url,
        legacy.id,
        `Superseded by the LCARS reviewer's approval of ${input.reviewHead}.`,
        headers,
        fetchImpl,
      ).catch((error: unknown) => {
        // The approval itself stands; the next approval retries this.
        logger.warn(
          'agent-lcars: could not dismiss superseded fleet change request %s on %s#%s:',
          legacy.id,
          input.repo,
          input.number,
          error,
        );
      });
    }
  }
  return { kind: 'verified' };
}
