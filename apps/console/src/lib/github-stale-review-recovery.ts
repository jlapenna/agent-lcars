import 'server-only';

import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { z } from 'zod';

import type { DispatchTokenProvider } from './github-app-tokens';
import {
  graphqlActorSchema,
  normalizeGraphqlActorLogin,
} from './graphql-actor';
import {
  type PrRemediationTrigger,
  recordPrRemediationOutcome,
} from './pr-remediation-observability';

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
const retargetSchema = z.object({
  id: z.string().min(1),
  actor: graphqlActorSchema.nullable(),
  previousRefName: z.string().min(1),
  currentRefName: z.string().min(1),
});
const reviewStateSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: sha,
        baseRefName: z.string().min(1),
        retargets: z.object({
          pageInfo: z.object({ hasPreviousPage: z.boolean() }),
          nodes: z.array(retargetSchema),
        }),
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
        headRefOid baseRefName reviewDecision
        retargets: timelineItems(last: 20, itemTypes: [BASE_REF_CHANGED_EVENT]) {
          pageInfo { hasPreviousPage }
          nodes { ... on BaseRefChangedEvent { id actor { __typename login } previousRefName currentRefName } }
        }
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

interface StaleApprovalReservation extends StaleApprovalRefresh {
  previousRetargetId: string | null;
}

export interface StaleApprovalAttempt extends StaleApprovalReservation {
  refreshed: boolean;
}

interface RecoveryDeps {
  tokens: DispatchTokenProvider;
  trigger?: PrRemediationTrigger;
  /** Atomically reserve one refresh per repository, PR and head. */
  claim: (refresh: StaleApprovalReservation) => Promise<boolean>;
  /** Atomically reserve at most one compensating write for this refresh. */
  claimRestore: () => Promise<boolean>;
  readAttempt: () => Promise<StaleApprovalAttempt | undefined>;
  recordRefresh: () => Promise<void>;
  githubApiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

const isFleetRetarget = (event: z.infer<typeof retargetSchema>) =>
  normalizeGraphqlActorLogin(event.actor)?.toLowerCase() === 'agent-lcars[bot]';

/** Refresh a stale base once per head and verify GitHub's target history before
 * an incremental review. Compensate when the refresh displaced a retarget. */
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
  const readReviewState = async () => {
    const { data } = await request(reviewStateSchema, '/graphql', {
      method: 'POST',
      body: { query: REVIEW_STATE_QUERY, variables: { owner, name, number } },
    });
    return data.repository.pullRequest;
  };
  const dismissalStillCurrent = (
    pr: Awaited<ReturnType<typeof readReviewState>>,
  ) => {
    const latest = pr.reviews.nodes.findLast(
      (review) =>
        review !== null &&
        normalizeGraphqlActorLogin(review.author)?.toLowerCase() ===
          REVIEWER_BOT_LOGIN &&
        ['APPROVED', 'DISMISSED', 'CHANGES_REQUESTED'].includes(review.state),
    );
    return (
      pr.headRefOid === head &&
      pr.baseRefName === base &&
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
  const [initial, existing] = await Promise.all([
    readPull(),
    deps.readAttempt(),
  ]);
  if (
    initial.merged ||
    initial.state !== 'open' ||
    initial.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()
  )
    return false;
  if (
    existing !== undefined &&
    (existing.reviewId !== reviewId ||
      existing.base !== base ||
      existing.refreshed)
  ) {
    return (
      existing.reviewId === reviewId &&
      existing.base === base &&
      existing.refreshed &&
      stillEligible(initial)
    );
  }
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
  const setBase = (target: string) =>
    request(pullSchema, pullPath, { method: 'PATCH', body: { base: target } });
  const hasLabel = (pull: z.infer<typeof pullSchema>) =>
    pull.labels.some((label) => label.name === STALE_BASE_LABEL);
  async function markFallback(
    pull: z.infer<typeof pullSchema>,
    reason: string,
  ): Promise<false> {
    if (pull.state !== 'open' || hasLabel(pull)) return false;
    logOutcome(reason, 'warn');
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
    recordPrRemediationOutcome({
      trigger: deps.trigger ?? 'webhook',
      outcome: 'error',
      reason,
      repo,
      number,
    });
    return false;
  }

  let reservation = existing;
  let after = initial;
  let state = await readReviewState();
  if (reservation === undefined) {
    if (!stillEligible(initial) || !dismissalStillCurrent(state)) return false;
    const comparison = await compare();
    if (
      initial.base.sha === comparison.base_commit.sha ||
      initial.base.sha === comparison.merge_base_commit.sha
    )
      return false;
    const before = await readPull();
    if (!stillEligible(before) || before.base.sha !== initial.base.sha)
      return false;
    // Take the audit baseline immediately before the single permitted refresh.
    state = await readReviewState();
    if (!dismissalStillCurrent(state)) return false;
    const claimed = {
      reviewId,
      base,
      mergeBase: comparison.merge_base_commit.sha,
      previousRetargetId: state.retargets.nodes.at(-1)?.id ?? null,
      refreshed: false,
    };
    if (!(await deps.claim(claimed))) return false;
    reservation = claimed;

    logOutcome('refreshing-base');
    try {
      await setBase(base);
    } catch {
      // A lost response can still have applied the edit. Inspect GitHub and
      // leave the reservation in place so redelivery never repeats the write.
      logOutcome('refresh-write-unconfirmed', 'warn');
    }
    [after, state] = await Promise.all([readPull(), readReviewState()]);
  }

  const { nodes, pageInfo } = state.retargets;
  const baseline = reservation.previousRetargetId;
  const index = nodes.findIndex((event) => event.id === baseline);
  if (index < 0 && (baseline !== null || pageInfo.hasPreviousPage)) {
    return markFallback(after, 'retarget-history-incomplete');
  }
  const changes = nodes.slice(index + 1);
  if (changes.length > 0) {
    const lastChange = changes.at(-1);
    const foreign = changes.findLast((event) => !isFleetRetarget(event));
    if (
      foreign !== undefined &&
      lastChange !== undefined &&
      isFleetRetarget(lastChange) &&
      lastChange.previousRefName === foreign.currentRefName &&
      lastChange.currentRefName === base &&
      after.base.ref === base &&
      state.baseRefName === base &&
      foreign.currentRefName !== base &&
      after.state === 'open' &&
      (await deps.claimRestore())
    ) {
      const latest = await readReviewState();
      if (
        latest.baseRefName === base &&
        latest.retargets.nodes.at(-1)?.id === lastChange.id
      ) {
        try {
          await setBase(foreign.currentRefName);
          const [restored, audited] = await Promise.all([
            readPull(),
            readReviewState(),
          ]);
          after = restored;
          if (
            restored.base.ref === foreign.currentRefName &&
            audited.baseRefName === foreign.currentRefName
          ) {
            logOutcome('retarget-restored', 'warn');
          } else {
            logOutcome('retarget-restore-unconfirmed', 'warn');
          }
        } catch {
          logOutcome('retarget-restore-unconfirmed', 'warn');
        }
      }
    }
    return markFallback(after, 'retarget-during-refresh');
  }

  if (!stillEligible(after) || !dismissalStillCurrent(state)) return false;
  const current = await compare();
  if (
    current.merge_base_commit.sha !== reservation.mergeBase ||
    (after.base.sha !== current.base_commit.sha &&
      after.base.sha !== current.merge_base_commit.sha)
  ) {
    return markFallback(after, 'refresh-unverified');
  }
  if (hasLabel(after)) {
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
  return true;
}
