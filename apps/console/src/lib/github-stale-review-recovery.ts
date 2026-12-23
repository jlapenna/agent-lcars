import 'server-only';

import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { z } from 'zod';

import type { DispatchTokenProvider } from './github-app-tokens';
import { createGithubClient, githubResponseStatus } from './github-client';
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
const MAX_RETARGET_RESTORES = 2;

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
  restoreTargets: string[];
}

interface RecoveryDeps {
  tokens: DispatchTokenProvider;
  trigger?: PrRemediationTrigger;
  /** Atomically reserve one refresh per repository, PR and head. */
  claim: (refresh: StaleApprovalReservation) => Promise<boolean>;
  /** Record the next compensating target before calling GitHub. */
  claimRestore: (
    previous: readonly string[],
    target: string,
  ) => Promise<boolean>;
  readAttempt: () => Promise<StaleApprovalAttempt | undefined>;
  recordRefresh: (mergeBase: string) => Promise<void>;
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
  const token = await deps.tokens.tokenFor(repo);
  const client = createGithubClient(token, {
    baseUrl: deps.githubApiBaseUrl,
    fetch: deps.fetchImpl,
    timeoutMs: 10_000,
    fetchInit: { cache: 'no-store', redirect: 'error' },
  });
  async function request<T>(
    schema: z.ZodType<T>,
    method: 'GET' | 'POST' | 'PATCH',
    fn: () => Promise<{ data: unknown }>,
  ): Promise<T> {
    try {
      return schema.parse((await fn()).data);
    } catch (error) {
      const status = githubResponseStatus(error);
      if (status !== undefined) {
        throw new Error(
          `GitHub stale approval recovery ${method} returned ${status}`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  const readPull = () =>
    request(pullSchema, 'GET', () =>
      client.rest.pulls.get({ owner, repo: name, pull_number: number }),
    );
  const compare = () =>
    request(comparisonSchema, 'GET', () =>
      client.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner,
        repo: name,
        basehead: `${base}...${head}`,
        per_page: 1,
      }),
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
    const { data } = await request(reviewStateSchema, 'POST', () =>
      client.request('POST /graphql', {
        query: REVIEW_STATE_QUERY,
        variables: { owner, name, number },
      }),
    );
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
  const logOutcome = (
    outcome: string,
    level: 'info' | 'warn' = 'info',
    targets: { currentBase?: string; maintainerBase?: string } = {},
  ) =>
    logger.structured(
      level,
      'LCARS stale approval recovery',
      {
        component: 'lcars-stale-approval-recovery',
        repo,
        number,
        head,
        outcome,
        ...targets,
      },
      { enrich: false },
    );
  const setBase = (target: string) =>
    request(pullSchema, 'PATCH', () =>
      client.rest.pulls.update({
        owner,
        repo: name,
        pull_number: number,
        base: target,
      }),
    );
  const hasLabel = (pull: z.infer<typeof pullSchema>) =>
    pull.labels.some((label) => label.name === STALE_BASE_LABEL);
  const labelExists = async (): Promise<boolean> => {
    try {
      await client.rest.issues.getLabel({
        owner,
        repo: name,
        name: STALE_BASE_LABEL,
      });
      return true;
    } catch (error) {
      if (githubResponseStatus(error) === 404) return false;
      throw error;
    }
  };
  async function markFallback(
    pull: z.infer<typeof pullSchema>,
    reason: string,
    maintainerBase?: string,
  ): Promise<false> {
    if (pull.state !== 'open' || hasLabel(pull)) return false;
    logOutcome(reason, 'warn', {
      currentBase: pull.base.ref,
      ...(maintainerBase === undefined ? {} : { maintainerBase }),
    });
    let exists: boolean;
    try {
      exists = await labelExists();
    } catch (error) {
      const status = githubResponseStatus(error);
      if (status !== undefined) {
        throw new Error(
          `GitHub could not read the stale base label (${status})`,
          { cause: error },
        );
      }
      throw error;
    }
    if (!exists) {
      try {
        await client.rest.issues.createLabel({
          owner,
          repo: name,
          name: STALE_BASE_LABEL,
          color: 'D93F0B',
          description:
            'Inspect the intended pull request target and refresh a stale GitHub base',
        });
      } catch (error) {
        const status = githubResponseStatus(error);
        if (status === 422) {
          const raceExists = await labelExists().catch(() => false);
          if (!raceExists) {
            throw new Error(
              `GitHub could not create the stale base label (${status})`,
              { cause: error },
            );
          }
        } else if (status !== undefined) {
          throw new Error(
            `GitHub could not create the stale base label (${status})`,
            { cause: error },
          );
        } else {
          throw error;
        }
      }
    }
    await request(z.array(z.object({ name: z.string() })), 'POST', () =>
      client.rest.issues.addLabels({
        owner,
        repo: name,
        issue_number: number,
        labels: [STALE_BASE_LABEL],
      }),
    );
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
    const claimed: StaleApprovalAttempt = {
      reviewId,
      base,
      mergeBase: comparison.merge_base_commit.sha,
      previousRetargetId: state.retargets.nodes.at(-1)?.id ?? null,
      refreshed: false,
      restoreTargets: [],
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

  const restores = [...reservation.restoreTargets];
  const baseline = reservation.previousRetargetId;
  // A compensation can encounter a newer retarget too. Use the same timeline
  // proof for the next write and leave further collisions for inspection.
  for (;;) {
    const { nodes, pageInfo } = state.retargets;
    const index = nodes.findIndex((event) => event.id === baseline);
    if (index < 0 && (baseline !== null || pageInfo.hasPreviousPage)) {
      return markFallback(after, 'retarget-history-incomplete');
    }
    const changes = nodes.slice(index + 1);
    const last = changes.at(-1);
    if (last === undefined && restores.length === 0) break;
    if (changes.some((event) => event.actor === null)) {
      return markFallback(after, 'retarget-actor-unconfirmed');
    }

    const maintainer = changes.findLast((event) => !isFleetRetarget(event));
    const intended = maintainer?.currentRefName;
    const attempted = restores.at(-1) ?? base;
    if (
      intended !== undefined &&
      restores.length > 0 &&
      last !== undefined &&
      last.currentRefName === intended &&
      after.base.ref === intended &&
      state.baseRefName === intended
    ) {
      return markFallback(after, 'retarget-restored', intended);
    }
    if (
      intended === undefined ||
      last === undefined ||
      !isFleetRetarget(last) ||
      last.previousRefName !== intended ||
      last.currentRefName !== attempted ||
      after.base.ref !== attempted ||
      state.baseRefName !== attempted ||
      intended === attempted ||
      after.state !== 'open' ||
      restores.length >= MAX_RETARGET_RESTORES
    ) {
      return markFallback(after, 'retarget-during-refresh', intended);
    }
    const latest = await readReviewState();
    if (
      latest.baseRefName !== attempted ||
      latest.retargets.nodes.at(-1)?.id !== last.id
    ) {
      return markFallback(
        await readPull(),
        'retarget-during-refresh',
        intended,
      );
    }
    if (!(await deps.claimRestore(restores, intended))) return false;
    restores.push(intended);
    try {
      await setBase(intended);
    } catch {
      logOutcome('retarget-restore-write-unconfirmed', 'warn', {
        maintainerBase: intended,
      });
    }
    [after, state] = await Promise.all([readPull(), readReviewState()]);
  }

  if (!stillEligible(after) || !dismissalStillCurrent(state)) return false;
  const current = await compare();
  if (
    after.base.sha !== current.base_commit.sha &&
    after.base.sha !== current.merge_base_commit.sha
  ) {
    return markFallback(after, 'refresh-unverified');
  }
  if (hasLabel(after)) {
    try {
      await client.rest.issues.removeLabel({
        owner,
        repo: name,
        issue_number: number,
        name: STALE_BASE_LABEL,
      });
    } catch (error) {
      const status = githubResponseStatus(error);
      if (status !== undefined && status !== 404) {
        throw new Error(
          `GitHub could not clear the stale base label (${status})`,
          { cause: error },
        );
      }
      if (status === undefined) throw error;
    }
  }
  await deps.recordRefresh(current.merge_base_commit.sha);
  logOutcome('base-refreshed');
  return true;
}
