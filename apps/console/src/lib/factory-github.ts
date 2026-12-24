import 'server-only';

import { createHash } from 'node:crypto';

import { acceptanceHistory, assessAcceptance } from './acceptance';
import type { TestResult } from './factory';
import { REPO_HEADER } from './github-app-tokens';
import { getGithubClient, parseRepoFilterParam } from './github-client';

export async function reviewSnapshot(
  repo: string,
  number: number,
  deadline?: number,
) {
  const watched = parseRepoFilterParam(repo);
  if (!watched) throw new Error('Repository not watched');
  const client = getGithubClient();
  const request = deadline
    ? {
        signal: AbortSignal.timeout(
          Math.min(10000, Math.max(1, deadline - Date.now() - 3000)),
        ),
        retries: 0,
      }
    : undefined;
  const params = {
    ...(request ? { request } : {}),
    owner: watched.owner,
    repo: watched.name,
    pull_number: number,
    headers: { [REPO_HEADER]: repo },
  };
  const options = { ...params, per_page: 100 };
  const reviews = deadline
    ? (await client.rest.pulls.listReviews(options)).data
    : await client.paginate(client.rest.pulls.listReviews, {
        ...params,
        per_page: 100,
      });
  if (deadline && reviews.length >= 100)
    throw new Error('Incomplete review history');
  const history = acceptanceHistory(reviews);
  const { data: pr } = await client.rest.pulls.get(params);
  const head = pr.head.sha;
  const query = {
    owner: watched.owner,
    repo: watched.name,
    headers: params.headers,
    ref: head,
    per_page: 100,
    filter: 'latest' as const,
  };
  async function loadChecks() {
    if (!deadline)
      return client
        .paginate(client.rest.checks.listForRef, query)
        .catch(() => []);
    const { data } = await client.rest.checks.listForRef({ ...query, request });
    if (data.total_count > data.check_runs.length)
      throw new Error('Incomplete checks');
    return data.check_runs;
  }
  const checks =
    history[0]?.commit === head && history[0].rows.length
      ? await loadChecks()
      : [];
  const current = history[0];
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(current ?? null))
    .digest('hex');
  return {
    pr,
    head,
    fingerprint,
    history: assessAcceptance(history.slice(0, 10), head, checks),
    approved: reviews.some(
      (r) => r.id === current?.id && r.state === 'APPROVED',
    ),
    first: history.length === 1,
    corrected: history
      .slice(1)
      .some(
        (h) =>
          h.commit !== head &&
          h.rows.some((r) => r.status === 'failed') &&
          reviews.some((r) => r.id === h.id && r.state === 'CHANGES_REQUESTED'),
      ),
    interventions: reviews.filter(
      (r) => r.state === 'CHANGES_REQUESTED' && r.user?.type === 'User',
    ).length,
    applicable: (tests: TestResult[]) =>
      tests.filter(
        (t) =>
          t.source === 'isolated' ||
          checks.some(
            (c) =>
              c.id === t.checkId &&
              c.head_sha === head &&
              c.app?.slug === 'github-actions' &&
              c.conclusion === (t.status === 'passed' ? 'success' : 'failure'),
          ),
      ),
  };
}
