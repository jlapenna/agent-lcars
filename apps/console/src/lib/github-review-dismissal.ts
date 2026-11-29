import 'server-only';

/** A dismissal GitHub refused, with what a caller needs to decide whether a
 *  retry can change the answer. */
export class GithubReviewDismissalError extends Error {
  override readonly name = 'GithubReviewDismissalError';
  constructor(
    readonly reviewId: number,
    readonly status: number,
    /** GitHub said to slow down: `retry-after`, or no requests left. */
    readonly rateLimited: boolean,
  ) {
    super(`Dismissing GitHub review ${reviewId} failed (${status})`);
  }

  /** Retrying cannot succeed: the review or pull request is gone, the
   *  request is unacceptable, or the App lacks the right. */
  get permanent(): boolean {
    return (
      [404, 410, 422].includes(this.status) ||
      (this.status === 403 && !this.rateLimited)
    );
  }
}

export async function dismissGithubReview(
  pullRequestUrl: string,
  reviewId: number,
  message: string,
  headers: HeadersInit,
  fetchImpl = fetch,
): Promise<void> {
  const response = await fetchImpl(
    `${pullRequestUrl}/reviews/${reviewId}/dismissals`,
    {
      method: 'PUT',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ message, event: 'DISMISS' }),
    },
  );
  if (!response.ok) {
    throw new GithubReviewDismissalError(
      reviewId,
      response.status,
      response.status === 429 ||
        response.headers.has('retry-after') ||
        response.headers.get('x-ratelimit-remaining') === '0',
    );
  }
}

/**
 * Withdraws one approval as the LCARS reviewer (#3595). A review that is no
 * longer an approval needs nothing more. A failure a retry could change (a
 * rate limit, a 5xx, a lost read) throws so the caller retries. When GitHub
 * permanently refuses to withdraw a still-counted approval, the gate is
 * closed another way: the reviewer's change request outweighs it until LCARS
 * itself approves a head, and `status:needs-human` stops remediation and
 * disarms auto-merge.
 */
export async function withdrawApprovalOrBlock(input: {
  apiBaseUrl: string;
  repo: string;
  number: number;
  reviewId: number;
  message: string;
  reviewerToken: string;
  /** The fleet token, which can label; the reviewer App cannot. */
  labelToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<'withdrawn' | 'not-approved' | 'blocked'> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const pull = `${input.apiBaseUrl}/repos/${input.repo}/pulls/${input.number}`;
  const headers = {
    authorization: `Bearer ${input.reviewerToken}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
  };
  try {
    await dismissGithubReview(
      pull,
      input.reviewId,
      input.message,
      headers,
      fetchImpl,
    );
    return 'withdrawn';
  } catch (error) {
    const current = await fetchImpl(`${pull}/reviews/${input.reviewId}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    const state = current?.ok
      ? ((await current.json().catch(() => ({}))) as { state?: string }).state
      : undefined;
    if (state !== undefined && state !== 'APPROVED') return 'not-approved';
    if (
      !(error instanceof GithubReviewDismissalError) ||
      !error.permanent ||
      state !== 'APPROVED'
    )
      throw error;
  }
  const block = await fetchImpl(`${pull}/reviews`, {
    method: 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      event: 'REQUEST_CHANGES',
      body: 'A fleet implementation identity approved this pull request, and GitHub refused to let LCARS withdraw that approval. Only the LCARS reviewer answers the review gate, so this change request holds the merge until a person checks the approval.',
    }),
  });
  if (!block.ok)
    throw new Error(
      `Blocking ${input.repo}#${input.number} after a fleet approval failed (${block.status})`,
    );
  const label = await fetchImpl(
    `${input.apiBaseUrl}/repos/${input.repo}/issues/${input.number}/labels`,
    {
      method: 'POST',
      headers: {
        ...headers,
        authorization: `Bearer ${await input.labelToken()}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ labels: ['status:needs-human'] }),
    },
  );
  if (!label.ok)
    throw new Error(
      `Labeling ${input.repo}#${input.number} for a human failed (${label.status})`,
    );
  return 'blocked';
}
