// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import {
  GithubReviewDismissalError,
  withdrawApprovalOrBlock,
} from './github-review-dismissal';

const PULL = 'https://api.github.com/repos/octo/example/pulls/7';

function github(options: {
  dismissal: number;
  dismissalHeaders?: Record<string, string>;
  state?: string;
}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/dismissals'))
      return new Response('{}', {
        status: options.dismissal,
        headers: options.dismissalHeaders,
      });
    if (url === `${PULL}/reviews/5`)
      return Response.json({ id: 5, state: options.state ?? 'APPROVED' });
    if (url === `${PULL}/reviews` && init?.method === 'POST')
      return Response.json({ id: 9 }, { status: 200 });
    if (url.endsWith('/issues/7/labels')) return Response.json([]);
    return new Response(null, { status: 500 });
  });
}

const withdraw = (fetchImpl: ReturnType<typeof github>) =>
  withdrawApprovalOrBlock({
    apiBaseUrl: 'https://api.github.com',
    repo: 'octo/example',
    number: 7,
    reviewId: 5,
    message: 'Only the LCARS reviewer can approve.',
    reviewerToken: 'reviewer',
    labelToken: async () => 'fleet',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });

const posted = (fetchImpl: ReturnType<typeof github>) =>
  fetchImpl.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url]) => String(url));

describe('withdrawApprovalOrBlock', () => {
  it('withdraws an approval GitHub lets it dismiss', async () => {
    const fetchImpl = github({ dismissal: 200 });
    expect(await withdraw(fetchImpl)).toBe('withdrawn');
    expect(posted(fetchImpl)).toEqual([]);
  });

  it('needs nothing more when the review is no longer an approval', async () => {
    const fetchImpl = github({ dismissal: 422, state: 'DISMISSED' });
    expect(await withdraw(fetchImpl)).toBe('not-approved');
    expect(posted(fetchImpl)).toEqual([]);
  });

  it.each([
    ['a rate limit', 403, { 'retry-after': '60' }],
    ['a quota that ran out', 403, { 'x-ratelimit-remaining': '0' }],
    ['a 429', 429, {}],
    ['a 5xx', 502, {}],
  ])('retries after %s', async (_name, status, dismissalHeaders) => {
    const fetchImpl = github({ dismissal: status, dismissalHeaders });
    await expect(withdraw(fetchImpl)).rejects.toBeInstanceOf(
      GithubReviewDismissalError,
    );
    expect(posted(fetchImpl)).toEqual([]);
  });

  it('blocks the merge for a human when GitHub refuses for good', async () => {
    const fetchImpl = github({ dismissal: 403 });
    expect(await withdraw(fetchImpl)).toBe('blocked');
    expect(posted(fetchImpl)).toEqual([
      `${PULL}/reviews`,
      'https://api.github.com/repos/octo/example/issues/7/labels',
    ]);
    const review = fetchImpl.mock.calls.find(
      ([url, init]) =>
        String(url) === `${PULL}/reviews` && init?.method === 'POST',
    );
    expect(JSON.parse(String(review?.[1]?.body))).toMatchObject({
      event: 'REQUEST_CHANGES',
    });
  });
});
