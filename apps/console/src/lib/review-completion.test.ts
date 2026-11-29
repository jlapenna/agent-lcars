// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import {
  ReviewCompletionUnavailable,
  verifyReviewCompletion,
} from './review-completion';

const REVIEWED = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);
const PR = 'https://api.github.com/repos/octo/example/pulls/7';

function github(
  reviews: Record<string, unknown>[],
  failRead = false,
  head = REVIEWED,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PUT') return new Response('{}', { status: 200 });
    if (failRead) return new Response('down', { status: 502 });
    if (url === PR) return Response.json({ head: { sha: head } });
    if (url === `${PR}/reviews?per_page=100`) return Response.json(reviews);
    const id = Number(url.slice(`${PR}/reviews/`.length));
    return Response.json(reviews.find((review) => review['id'] === id));
  });
}

const dismissed = (fetchImpl: ReturnType<typeof github>) =>
  fetchImpl.mock.calls
    .filter(([, init]) => init?.method === 'PUT')
    .map(([url]) => String(url));

const verify = (fetchImpl: ReturnType<typeof github>, reviewId: number) =>
  verifyReviewCompletion({
    repo: 'octo/example',
    number: 7,
    reviewId,
    reviewHead: REVIEWED,
    token: 't',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });

describe('verifyReviewCompletion', () => {
  it('withdraws an approval of a head the run was not dispatched to review', async () => {
    const fetchImpl = github([
      {
        id: 5,
        state: 'APPROVED',
        commit_id: PUSHED,
        user: { login: 'agent-lcars-reviewer[bot]' },
      },
    ]);
    expect(await verify(fetchImpl, 5)).toEqual({
      kind: 'head-mismatch',
      reviewedCommit: PUSHED,
    });
    expect(dismissed(fetchImpl)).toEqual([`${PR}/reviews/5/dismissals`]);
  });

  it('withdraws an approval of the dispatched head once the pull request moved on', async () => {
    const fetchImpl = github(
      [
        {
          id: 5,
          state: 'APPROVED',
          commit_id: REVIEWED,
          user: { login: 'agent-lcars-reviewer[bot]' },
        },
      ],
      false,
      PUSHED,
    );
    expect(await verify(fetchImpl, 5)).toEqual({
      kind: 'head-mismatch',
      reviewedCommit: REVIEWED,
    });
    expect(dismissed(fetchImpl)).toEqual([`${PR}/reviews/5/dismissals`]);
  });

  it('keeps a change request whatever head it names', async () => {
    const fetchImpl = github([
      {
        id: 5,
        state: 'CHANGES_REQUESTED',
        commit_id: PUSHED,
        user: { login: 'agent-lcars-reviewer[bot]' },
      },
    ]);
    expect(await verify(fetchImpl, 5)).toEqual({ kind: 'verified' });
    expect(dismissed(fetchImpl)).toEqual([]);
  });

  it("retires the fleet App's older change request once the reviewer approves", async () => {
    const fetchImpl = github([
      {
        id: 3,
        state: 'CHANGES_REQUESTED',
        commit_id: 'c'.repeat(40),
        user: { login: 'agent-lcars[bot]' },
      },
      {
        id: 5,
        state: 'APPROVED',
        commit_id: REVIEWED,
        user: { login: 'agent-lcars-reviewer[bot]' },
      },
    ]);
    expect(await verify(fetchImpl, 5)).toEqual({ kind: 'verified' });
    expect(dismissed(fetchImpl)).toEqual([`${PR}/reviews/3/dismissals`]);
  });

  it('leaves the fleet App alone once its latest verdict cleared', async () => {
    const fetchImpl = github([
      {
        id: 3,
        state: 'CHANGES_REQUESTED',
        commit_id: 'c'.repeat(40),
        user: { login: 'agent-lcars[bot]' },
      },
      {
        id: 4,
        state: 'DISMISSED',
        commit_id: 'c'.repeat(40),
        user: { login: 'agent-lcars[bot]' },
      },
      {
        id: 5,
        state: 'APPROVED',
        commit_id: REVIEWED,
        user: { login: 'agent-lcars-reviewer[bot]' },
      },
    ]);
    expect(await verify(fetchImpl, 5)).toEqual({ kind: 'verified' });
    expect(dismissed(fetchImpl)).toEqual([]);
  });

  it('asks for a retry when GitHub cannot be read', async () => {
    await expect(verify(github([], true), 5)).rejects.toBeInstanceOf(
      ReviewCompletionUnavailable,
    );
  });
});
