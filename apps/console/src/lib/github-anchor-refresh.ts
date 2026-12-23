import 'server-only';

import { logger } from '@agent-lcars/logging';
import type {
  GithubAnchorProjection,
  OrchestratorStore,
} from '@agent-lcars/orchestrator';

import { githubAnchorProjectionFromDelivery } from './github-anchor-projection';
import { getGithubClient } from './github-client';
import { normalizeGraphqlActorLogin } from './graphql-actor';
import { issueFromGithubProjection } from './issue-trackers';
import { createOrchestratorRuntime } from './orchestrator-runtime';

const ENRICHMENT_BATCH_SIZE = 25;

interface RawAnchorDetails {
  body?: string | null;
  comments?: {
    nodes?: ({
      body?: string;
      url?: string;
      createdAt?: string;
      updatedAt?: string;
      author?: { __typename?: string | null; login?: string } | null;
    } | null)[];
  } | null;
  createdAt?: string;
  headRefName?: string;
  headRefOid?: string;
  headRepository?: { nameWithOwner?: string } | null;
  isDraft?: boolean;
  mergedAt?: string | null;
  mergeCommit?: { oid: string } | null;
  mergeStateStatus?: string;
  autoMergeRequest?: { enabledAt?: string } | null;
  reviewDecision?: string | null;
  reviewRequests?: {
    nodes?: ({ requestedReviewer?: { login?: string } | null } | null)[];
  } | null;
  reviewThreads?: {
    totalCount?: number;
    nodes?: ({ id?: string; isResolved?: boolean } | null)[];
  } | null;
  commits?: {
    nodes?: ({
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            totalCount?: number;
            nodes?: ({
              name?: string;
              status?: string;
              conclusion?: string | null;
              detailsUrl?: string | null;
            } | null)[];
          } | null;
        } | null;
      } | null;
    } | null)[];
  } | null;
}

function anchorAlias(number: number): string {
  return `i${number}`;
}

/** An exact anchor read includes bounded presentation fields that a webhook
 * body can omit. This is invoked only by control-plane refreshes, never by a
 * console render. */
/**
 * GitHub answers a GraphQL query with partial data plus an `errors` array
 * when one field is not readable by the caller, and Octokit turns any
 * `errors` into a thrown `GraphqlResponseError` that still carries `.data`.
 * The enrichment query walks a commit's `statusCheckRollup`, and a check
 * run posted by an app outside this installation's permissions answers
 * FORBIDDEN for that one node while everything else resolves. Treating
 * that as total failure made every webhook touching such a PR 500 until its
 * retry budget ran out, then hand itself a fresh budget -- forever
 * (sprinkles#5628 held the queue for a day and starved every other
 * delivery). Partial data is the answer GitHub gave; use it, say so, and
 * let the unreadable node stay `null` like any other absent field.
 */
async function graphqlTolerantOfPartialErrors<T extends object>(
  github: Pick<ReturnType<typeof getGithubClient>, 'graphql'>,
  query: string,
  variables: Record<string, string>,
  repository: string,
): Promise<{
  data: T;
  errors: { message?: string; path?: (string | number)[] }[];
}> {
  try {
    return { data: await github.graphql<T>(query, variables), errors: [] };
  } catch (error) {
    const partial = (error as { data?: unknown; errors?: unknown[] }).data;
    if (
      partial === null ||
      typeof partial !== 'object' ||
      (partial as { repository?: unknown }).repository == null
    ) {
      throw error;
    }
    const reportedErrors = (
      error as { errors?: { message?: string; path?: (string | number)[] }[] }
    ).errors;
    // A rejected response without field provenance cannot certify merge nulls.
    const errors = reportedErrors?.length ? reportedErrors : [{}];
    logger.warn(
      `agent-lcars: using partial GitHub GraphQL data for ${repository} enrichment (${errors.length} field error${errors.length === 1 ? '' : 's'}: ${errors
        .map((e) => e.message ?? 'unknown')
        .join('; ')})`,
    );
    return { data: partial as T, errors };
  }
}

export async function enrichGithubAnchorProjections(
  repository: string,
  projections: GithubAnchorProjection[],
  github: Pick<
    ReturnType<typeof getGithubClient>,
    'graphql'
  > = getGithubClient(),
): Promise<GithubAnchorProjection[]> {
  const [owner, name] = repository.split('/');
  const enriched = new Map<string, GithubAnchorProjection>();
  for (
    let offset = 0;
    offset < projections.length;
    offset += ENRICHMENT_BATCH_SIZE
  ) {
    const batch = projections.slice(offset, offset + ENRICHMENT_BATCH_SIZE);
    const selection = batch
      .map(
        (projection) =>
          `${anchorAlias(projection.anchor.issue)}: issueOrPullRequest(number: ${projection.anchor.issue}) {
        ... on Issue { body comments(last: 1) { nodes { body url createdAt updatedAt author { __typename login } } } }
        ... on PullRequest {
          body isDraft mergedAt mergeCommit { oid } mergeStateStatus reviewDecision
          autoMergeRequest { enabledAt }
          createdAt headRefName headRefOid headRepository { nameWithOwner }
          comments(last: 1) { nodes { body url createdAt updatedAt author { __typename login } } }
          reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
          reviewThreads(first: 100) { totalCount nodes { id isResolved } }
          commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { totalCount nodes { ... on CheckRun { name status conclusion detailsUrl } } } } } } }
        }
      }`,
      )
      .join('\n');
    const response = await graphqlTolerantOfPartialErrors<{
      repository?: Record<string, RawAnchorDetails>;
    }>(
      github,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${selection} } }`,
      { owner: owner as string, name: name as string },
      repository,
    );
    for (const projection of batch) {
      const detail =
        response.data.repository?.[anchorAlias(projection.anchor.issue)];
      if (detail == null) continue;
      // Error-null is not a successful unmerged observation. Missing paths
      // are conservative; unrelated check-run failures preserve valid evidence.
      const mergePath = [
        'repository',
        anchorAlias(projection.anchor.issue),
        'mergedAt',
      ];
      const mergeFieldFailed = response.errors.some(
        ({ path }) =>
          !Array.isArray(path) ||
          path
            .slice(0, mergePath.length)
            .every((part, index) => part === mergePath[index]),
      );
      const reviewFieldFailed = response.errors.some(
        ({ path }) =>
          !Array.isArray(path) ||
          ['reviewDecision', 'autoMergeRequest'].some((field) => {
            const expected = [
              'repository',
              anchorAlias(projection.anchor.issue),
              field,
            ];
            return path
              .slice(0, expected.length)
              .every((part, index) => part === expected[index]);
          }),
      );
      const contexts =
        detail.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
      const checkRuns = (contexts?.nodes ?? []).flatMap((check) =>
        check?.name
          ? [
              {
                name: check.name,
                url: check.detailsUrl ?? projection.url,
                status: check.status?.toLowerCase() ?? 'completed',
                conclusion: check.conclusion?.toLowerCase() ?? null,
              },
            ]
          : [],
      );
      const latestComment = detail.comments?.nodes?.at(-1);
      const latestCommentAuthor = normalizeGraphqlActorLogin(
        latestComment?.author,
      );
      const mergeableState = detail.mergeStateStatus?.toLowerCase();
      const threadNodes = detail.reviewThreads?.nodes ?? [];
      const unresolvedReviewThreadIds = threadNodes.flatMap((thread) =>
        thread?.isResolved === false && thread.id !== undefined
          ? [thread.id]
          : [],
      );
      const unresolvedReviewThreadCount =
        unresolvedReviewThreadIds.length +
        Math.max(
          0,
          (detail.reviewThreads?.totalCount ?? threadNodes.length) -
            threadNodes.length,
        );
      const {
        headSha: _previousHead,
        mergeCommit: _previousMerge,
        ...withoutHead
      } = projection;
      enriched.set(`${projection.anchor.repo}#${projection.anchor.issue}`, {
        ...withoutHead,
        ...(detail.body === undefined || detail.body === null
          ? {}
          : { body: detail.body }),
        ...(latestComment?.body === undefined ||
        latestComment.url === undefined ||
        latestComment.createdAt === undefined
          ? {}
          : {
              lastComment: {
                body: latestComment.body,
                url: latestComment.url,
                createdAt: latestComment.createdAt,
                ...(latestComment.updatedAt === undefined
                  ? {}
                  : { updatedAt: latestComment.updatedAt }),
                ...(latestCommentAuthor === undefined
                  ? {}
                  : { author: latestCommentAuthor }),
              },
            }),
        ...(projection.kind === 'pr'
          ? {
              ...(detail.createdAt && { createdAt: detail.createdAt }),
              ...(detail.headRefName && { headRefName: detail.headRefName }),
              ...(detail.headRefOid &&
                detail.headRefName &&
                detail.headRepository?.nameWithOwner && {
                  headSha: detail.headRefOid,
                }),
              ...(detail.headRepository?.nameWithOwner && {
                headRepository: detail.headRepository.nameWithOwner,
              }),
              draft: detail.isDraft ?? projection.draft ?? false,
              ...(mergeFieldFailed || detail.mergedAt === undefined
                ? {}
                : { mergedAt: detail.mergedAt }),
              ...(!mergeFieldFailed &&
              detail.mergedAt &&
              detail.mergeCommit?.oid
                ? { mergeCommit: detail.mergeCommit.oid }
                : {}),
              mergeableState:
                mergeableState === 'clean' ||
                mergeableState === 'dirty' ||
                mergeableState === 'blocked' ||
                mergeableState === 'unstable' ||
                mergeableState === 'behind' ||
                mergeableState === 'draft' ||
                mergeableState === 'unknown'
                  ? mergeableState
                  : 'unknown',
              autoMergeEnabled:
                !reviewFieldFailed && detail.autoMergeRequest != null,
              reviewRequirement: reviewFieldFailed
                ? 'unknown'
                : detail.reviewDecision === 'REVIEW_REQUIRED' ||
                    detail.reviewDecision === 'CHANGES_REQUESTED'
                  ? 'required'
                  : detail.reviewDecision === null ||
                      detail.reviewDecision === 'APPROVED'
                    ? 'not-required'
                    : 'unknown',
              requestedReviewerLogins: (
                detail.reviewRequests?.nodes ?? []
              ).flatMap((request) =>
                request?.requestedReviewer?.login === undefined
                  ? []
                  : [request.requestedReviewer.login],
              ),
              checkRuns,
              failingChecks: checkRuns
                .filter(
                  (check) =>
                    check.status === 'completed' &&
                    check.conclusion === 'failure',
                )
                .map(({ name, url }) => ({ name, url })),
              ciRunning: checkRuns.some(
                (check) => check.status !== 'completed',
              ),
              unresolvedReviewThreadCount,
              unresolvedReviewThreadIds,
              checksTruncated:
                (contexts?.totalCount ?? 0) > (contexts?.nodes?.length ?? 0),
              reviewThreadsTruncated:
                (detail.reviewThreads?.totalCount ?? 0) > threadNodes.length,
            }
          : {}),
      });
    }
  }
  return projections.map(
    (projection) =>
      enriched.get(`${projection.anchor.repo}#${projection.anchor.issue}`) ??
      projection,
  );
}

export interface GithubAnchorProjectionRefreshDeps {
  readonly store: Pick<
    OrchestratorStore,
    'beginGithubAnchorProjectionRefresh' | 'applyGithubAnchorProjectionRefresh'
  >;
  load(
    anchor: GithubAnchorProjection['anchor'],
  ): Promise<GithubAnchorProjection>;
}

function isGithubNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as { status: unknown }).status === 404
  );
}

/** One fence-protected exact refresh path for webhook invalidations. No
 * webhook payload is merged into persisted state.
 *
 * Returns `undefined` when this attempt wrote nothing: the anchor was
 * deleted or 404s, or a newer refresh superseded this one.
 *
 * Superseded is a success, not a failure, and it is deliberately not
 * retried. `applyGithubAnchorProjectionRefresh` returns `false` for exactly
 * one reason -- some racer called `begin` after we did -- and because every
 * projection comes from an exact live GitHub read rather than the delivery
 * payload, that racer's read starts strictly later than ours and is
 * therefore strictly fresher. Retrying would mean calling `begin` again,
 * which invalidates the very racer about to apply; under a burst of
 * deliveries for one busy anchor that turns into mutual starvation, with
 * every attempt eventually giving up (#1762, after #1747's backoff proved
 * far too short to decorrelate reads that take hundreds of milliseconds).
 * A racer that instead dies before applying is covered by its own delivery:
 * a Cloud Tasks task is not acked until its handler returns 2xx. */
export async function refreshGithubAnchorProjection(
  deps: GithubAnchorProjectionRefreshDeps,
  anchor: GithubAnchorProjection['anchor'],
  input: { deleted?: boolean } = {},
): Promise<GithubAnchorProjection | undefined> {
  const generation =
    await deps.store.beginGithubAnchorProjectionRefresh(anchor);
  let projection: GithubAnchorProjection | undefined;
  if (!input.deleted) {
    try {
      projection = await deps.load(anchor);
    } catch (error) {
      if (!isGithubNotFound(error)) throw error;
    }
  }
  const applied = await deps.store.applyGithubAnchorProjectionRefresh({
    anchor,
    generation,
    ...(projection === undefined ? {} : { projection }),
  });
  return applied ? projection : undefined;
}

async function loadCurrentGithubAnchorProjection(
  github: ReturnType<typeof getGithubClient>,
  anchor: GithubAnchorProjection['anchor'],
): Promise<GithubAnchorProjection> {
  const [owner, repo] = anchor.repo.split('/');
  const { data } = await github.rest.issues.get({
    owner: owner as string,
    repo: repo as string,
    issue_number: anchor.issue,
  });
  const projection = githubAnchorProjectionFromDelivery({
    event: 'issues',
    payload: { repository: { full_name: anchor.repo }, issue: data },
    observedAt: new Date().toISOString(),
  });
  if (projection === undefined) {
    throw new Error(
      `GitHub returned an invalid anchor: ${anchor.repo}#${anchor.issue}`,
    );
  }
  const [enriched] = await enrichGithubAnchorProjections(
    anchor.repo,
    [projection],
    github,
  );
  return enriched ?? projection;
}

/** Server-side webhook ingestion only. Queue rendering never invokes this. */
export async function refreshCurrentGithubAnchorProjection(
  anchor: GithubAnchorProjection['anchor'],
  input: { deleted?: boolean } = {},
): Promise<void> {
  const { store, orchestrator } = createOrchestratorRuntime();
  const github = getGithubClient();
  const projection = await refreshGithubAnchorProjection(
    {
      store,
      load: (current) => loadCurrentGithubAnchorProjection(github, current),
    },
    anchor,
    input,
  );
  if (projection)
    await orchestrator.refreshIssue(
      anchor,
      issueFromGithubProjection(projection),
    );
}
