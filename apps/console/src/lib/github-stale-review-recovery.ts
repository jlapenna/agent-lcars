import 'server-only';

import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { z } from 'zod';

import type { DispatchTokenProvider } from './github-app-tokens';
import {
  graphqlActorSchema,
  normalizeGraphqlActorLogin,
} from './graphql-actor';

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const repository = z.object({ full_name: z.string() });
const pullSchema = z.object({
  node_id: z.string().min(1),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
  base: z.object({ ref: z.string(), sha }),
  head: z.object({ sha, repo: repository.nullable() }),
  labels: z.array(z.object({ name: z.string() })),
});
const comparisonSchema = z.object({
  base_commit: z.object({ sha }),
  merge_base_commit: z.object({ sha }),
});
const reviewSchema = z.object({
  databaseId: z.number().nullable(),
  state: z.string(),
  author: graphqlActorSchema.nullable(),
  commit: z.object({ oid: sha }).nullable(),
});
const reviewStateSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: sha,
        reviewDecision: z.string().nullable(),
        reviews: z.object({ nodes: z.array(reviewSchema.nullable()) }),
        timelineItems: z.object({
          nodes: z.array(
            z
              .object({
                previousReviewState: z.string(),
                dismissalMessage: z.string().nullable(),
                pullRequestCommit: z
                  .object({ commit: z.object({ oid: sha }) })
                  .nullable(),
                review: z
                  .object({ databaseId: z.number().nullable() })
                  .nullable(),
              })
              .nullable(),
          ),
        }),
      }),
    }),
  }),
});

const REVIEW_STATE_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        headRefOid reviewDecision
        reviews(last: 20) {
          nodes { databaseId state author { __typename login } commit { oid } }
        }
        timelineItems(last: 20, itemTypes: [REVIEW_DISMISSED_EVENT]) {
          nodes {
            ... on ReviewDismissedEvent {
              previousReviewState dismissalMessage review { databaseId }
              pullRequestCommit { commit { oid } }
            }
          }
        }
      }
    }
  }
`;

// Use the same mutation as `gh pr edit --base`, the observed repair.
const REFRESH_BASE_MUTATION = `
  mutation($id: ID!, $base: String!) {
    updatePullRequest(input: {pullRequestId: $id, baseRefName: $base}) {
      pullRequest { id }
    }
  }
`;
const refreshSchema = z.object({
  data: z.object({
    updatePullRequest: z.object({ pullRequest: z.object({ id: z.string() }) }),
  }),
});

export interface DismissedLcarsApproval {
  repo: string;
  number: number;
  reviewId: number;
  head: string;
  base: string;
}

export interface StaleApprovalRefresh {
  reviewId: number;
  base: string;
  mergeBase: string;
}

export interface StaleApprovalAttempt extends StaleApprovalRefresh {
  refreshed: boolean;
}

interface RecoveryDeps {
  tokens: DispatchTokenProvider;
  /** Atomically reserve one repair attempt for the repository, PR and head. */
  claim: (refresh: StaleApprovalRefresh) => Promise<boolean>;
  readAttempt: () => Promise<StaleApprovalAttempt | undefined>;
  recordRefresh: () => Promise<void>;
  githubApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Repair GitHub's stored base and leave review publication to the existing
 * reviewer. The refresh receipt makes the same head eligible for one new review. */
export async function recoverStaleLcarsApproval(
  deps: RecoveryDeps,
  input: DismissedLcarsApproval,
): Promise<boolean> {
  const { repo, number, reviewId, head, base } = input;
  const [owner, name] = repo.split('/');
  const apiBaseUrl = deps.githubApiBaseUrl ?? 'https://api.github.com';
  const pullPath = `/repos/${repo}/pulls/${number}`;
  const token = await deps.tokens.tokenFor(repo);
  const fetchImpl = deps.fetchImpl ?? fetch;
  async function request<T>(
    schema: z.ZodType<T>,
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const method = options.method ?? 'GET';
    const response = await fetchImpl(`${apiBaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
    if (!response.ok) {
      throw new Error(
        `GitHub stale approval recovery ${method} returned ${response.status}`,
      );
    }
    return schema.parse(await response.json());
  }
  const readPull = () => request(pullSchema, pullPath);
  const compare = () =>
    request(
      comparisonSchema,
      `/repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=1`,
    );
  const stillEligible = (pull: z.infer<typeof pullSchema>) =>
    pull.state === 'open' &&
    !pull.draft &&
    !pull.merged &&
    pull.head.sha === head &&
    pull.head.repo?.full_name.toLowerCase() === repo.toLowerCase() &&
    pull.base.ref === base &&
    !pull.labels.some(
      ({ name }) => name === 'status:needs-human' || name === 'status:blocked',
    );
  const dismissalStillCurrent = async () => {
    const { data } = await request(reviewStateSchema, '/graphql', {
      method: 'POST',
      body: { query: REVIEW_STATE_QUERY, variables: { owner, name, number } },
    });
    const pr = data.repository.pullRequest;
    const latest = pr.reviews.nodes.findLast(
      (review) =>
        review !== null &&
        normalizeGraphqlActorLogin(review.author)?.toLowerCase() ===
          REVIEWER_BOT_LOGIN &&
        ['APPROVED', 'DISMISSED', 'CHANGES_REQUESTED'].includes(review.state),
    );
    return (
      pr.headRefOid === head &&
      pr.reviewDecision === 'REVIEW_REQUIRED' &&
      latest?.databaseId === reviewId &&
      latest.state === 'DISMISSED' &&
      latest.commit?.oid === head &&
      pr.timelineItems.nodes.some(
        (event) =>
          event?.review?.databaseId === reviewId &&
          event.previousReviewState === 'APPROVED' &&
          event.dismissalMessage === 'The merge-base changed after approval.' &&
          event.pullRequestCommit === null,
      )
    );
  };
  const initial = await readPull();
  if (!stillEligible(initial) || !(await dismissalStillCurrent())) return false;
  const comparison = await compare();
  const tip = comparison.base_commit.sha;
  const mergeBase = comparison.merge_base_commit.sha;
  const isCurrentBase = (stored: string) =>
    stored === tip || stored === mergeBase;
  const logOutcome = (outcome: string, level: 'info' | 'warn' = 'info') =>
    logger.structured(
      level,
      'LCARS stale approval recovery',
      {
        component: 'lcars-stale-approval-recovery',
        repo,
        number,
        head,
        outcome,
      },
      { enrich: false },
    );
  const refresh = { reviewId, base, mergeBase };
  const currentAttempt = async () => {
    const attempt = await deps.readAttempt();
    return attempt?.reviewId === reviewId &&
      attempt.base === base &&
      attempt.mergeBase === mergeBase
      ? attempt
      : undefined;
  };
  if (isCurrentBase(initial.base.sha)) {
    // The mutation may have succeeded even if its response or the receipt
    // update was lost. Verify the receipt without repeating the mutation.
    const attempt = await currentAttempt();
    if (attempt === undefined) return false;
    if (!attempt.refreshed) {
      await deps.recordRefresh();
      logOutcome('base-refreshed');
    }
    return true;
  }
  if (!(await deps.claim(refresh))) {
    if ((await currentAttempt())?.refreshed === false) {
      throw new Error('GitHub still reports the stale pull request base');
    }
    return false;
  }
  const before = await readPull();
  if (!stillEligible(before) || before.base.sha !== initial.base.sha)
    return false;

  logOutcome('refreshing-base');
  try {
    await request(refreshSchema, '/graphql', {
      method: 'POST',
      body: {
        query: REFRESH_BASE_MUTATION,
        variables: { id: before.node_id, base },
      },
    });
    const [after, current] = await Promise.all([readPull(), compare()]);
    if (!stillEligible(after) || current.merge_base_commit.sha !== mergeBase) {
      logOutcome('refresh-unverified', 'warn');
      return false;
    }
    if (
      after.base.sha !== current.base_commit.sha &&
      after.base.sha !== mergeBase
    ) {
      // Let the existing webhook retry read the result again. The reservation
      // remains in place, so the delayed readback never repeats the mutation.
      throw new Error('GitHub still reports the stale pull request base');
    }
    await deps.recordRefresh();
    logOutcome('base-refreshed');
    return true;
  } catch (error) {
    logOutcome('recovery-failed', 'warn');
    throw error;
  }
}
