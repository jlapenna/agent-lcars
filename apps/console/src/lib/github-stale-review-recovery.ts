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

const STALE_BASE_LABEL = 'merge:stale-base-detected';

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
  /** Atomically record the stale base once for the repository, PR and head. */
  claim: (refresh: StaleApprovalRefresh) => Promise<boolean>;
  readAttempt: () => Promise<StaleApprovalAttempt | undefined>;
  recordRefresh: () => Promise<void>;
  githubApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Report a stale stored base and verify a refresh before requesting a new review.
 * GitHub has no conditional base update. The operator owns that write. */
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
  function github(
    path: string,
    options: { method?: string; body?: unknown } = {},
  ) {
    return fetchImpl(`${apiBaseUrl}${path}`, {
      method: options.method ?? 'GET',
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
  }
  async function request<T>(
    schema: z.ZodType<T>,
    path: string,
    options?: { method?: string; body?: unknown },
  ): Promise<T> {
    const response = await github(path, options);
    if (!response.ok) {
      throw new Error(
        `GitHub stale approval recovery ${options?.method ?? 'GET'} returned ${response.status}`,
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
  const labelsPath = `/repos/${repo}/issues/${number}/labels`;
  const labelName = encodeURIComponent(STALE_BASE_LABEL);
  const hasLabel = initial.labels.some(
    (label) => label.name === STALE_BASE_LABEL,
  );
  const attempt = await deps.readAttempt();
  const sameAttempt =
    attempt?.reviewId === reviewId &&
    attempt.base === base &&
    attempt.mergeBase === mergeBase;
  if (isCurrentBase(initial.base.sha)) {
    if (!sameAttempt) return false;
    if (!attempt.refreshed) {
      if (hasLabel) {
        const removed = await github(`${labelsPath}/${labelName}`, {
          method: 'DELETE',
        });
        if (!removed.ok && removed.status !== 404) {
          throw new Error(
            `GitHub could not clear the stale base label (${removed.status})`,
          );
        }
      }
      await deps.recordRefresh();
      logOutcome('base-refreshed');
    }
    return true;
  }

  if (attempt?.refreshed === true || (attempt !== undefined && !sameAttempt))
    return false;
  if (attempt === undefined) {
    if (!(await deps.claim({ reviewId, base, mergeBase }))) return false;
    logOutcome('operator-refresh-required', 'warn');
  }
  // A replay after an interrupted label write can finish labeling; there is
  // no base mutation or replay of the dismissed verdict in either case.
  if (!hasLabel) {
    const latest = await readPull();
    if (!stillEligible(latest) || isCurrentBase(latest.base.sha)) return false;
    const repoLabelPath = `/repos/${repo}/labels/${labelName}`;
    const label = await github(repoLabelPath);
    if (label.status === 404) {
      const created = await github(`/repos/${repo}/labels`, {
        method: 'POST',
        body: {
          name: STALE_BASE_LABEL,
          color: 'D93F0B',
          description:
            'Verify the current head and reselect the same base branch if it is still stale',
        },
      });
      if (
        !created.ok &&
        !(created.status === 422 && (await github(repoLabelPath)).ok)
      ) {
        throw new Error(
          `GitHub could not create the stale base label (${created.status})`,
        );
      }
    } else if (!label.ok) {
      throw new Error(
        `GitHub could not read the stale base label (${label.status})`,
      );
    }
    await request(z.array(z.object({ name: z.string() })), labelsPath, {
      method: 'POST',
      body: { labels: [STALE_BASE_LABEL] },
    });
  }
  return false;
}
