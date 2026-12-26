import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { Orchestrator } from '@agent-lcars/orchestrator';
import { subscriptionMatches } from '@agent-lcars/work';
import { z } from 'zod';

import {
  MergeabilityPendingError,
  mergeabilityReadError,
} from './agent-event-failures';
import {
  type AgentEventRoutingDeps,
  defaultAgentEventPublisher,
  routeAgentEventToSubscriptions,
} from './agent-event-routing';
import {
  agentEventSubscriptionStore,
  type StoredAgentEventSubscription,
} from './agent-event-store';
import { deployEvent } from './deploy-status';
import {
  agentEventDetail,
  type CheckRunState,
  checksDetail,
  finalizeGithubAgentEvent,
  finishedChecks,
  type GithubAgentEventCandidate,
  githubAgentEventCandidates,
  type GithubDerivedRead,
  type GithubWebhookDelivery,
} from './github-agent-events';
import { getGithubClient } from './github-client';
import {
  isReadyToMerge,
  mergeabilityCandidates,
  mergeabilityTrigger,
  readPullRequestMergeability,
  readyToMergeCandidate,
} from './github-pr-mergeability-events';
import {
  enqueueGitHubAgentEvents,
  type GitHubWebhookEnvelope,
} from './hosted-webhook-queue';
import { queueWorkEventResume } from './work-event-resume';

/**
 * Delivery of GitHub App webhooks to subscribed agents (#3569). The webhook
 * routes hand a delivery that could stand for an event to its own Cloud
 * Task (`queueGithubAgentEvents`), after their existing handling and without
 * waiting on it; the task's route calls {@link routeGithubAgentEvents}.
 */

export interface PullState {
  /** Undefined when there are more threads than this source reads. */
  readonly openThreads: number | undefined;
  /** GitHub's `mergeStateStatus`. */
  readonly merge: string;
}

/** The GitHub reads behind an event, made with the App's token. */
export interface GithubAgentEventReads {
  /** The latest check run per name on a commit, or undefined when there are
   * more than this source reads. */
  checkRuns(
    repository: string,
    headSha: string,
  ): Promise<CheckRunState[] | undefined>;
  /** The pull request's current head commit. */
  pullHeadSha(repository: string, number: number): Promise<string>;
  /** What a pull request still needs before it can merge. */
  pullState(repository: string, number: number): Promise<PullState>;
  /** The step that failed in the Actions job behind a check run. */
  failedStep(repository: string, jobId: number): Promise<string | undefined>;
}

const CHECK_RUN_PAGES = 3;
const PAGE = 100;

const checkRunsPage = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(
    z
      .object({
        id: z.number().int().positive(),
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        app: z.object({ slug: z.string().optional() }).nullish(),
      })
      .transform(({ app, ...run }) => ({ ...run, app: app?.slug })),
  ),
});

const pullStateResponse = z.object({
  repository: z.object({
    pullRequest: z
      .object({
        mergeStateStatus: z.string(),
        reviewThreads: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean() }),
          nodes: z.array(z.object({ isResolved: z.boolean() })),
        }),
      })
      .nullable(),
  }),
});

const PULL_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      mergeStateStatus
      reviewThreads(first: ${PAGE}) { pageInfo { hasNextPage } nodes { isResolved } }
    }
  }
}`;

function split(repository: string): { owner: string; repo: string } {
  const [owner, repo] = repository.split('/');
  return { owner, repo };
}

export const githubAgentEventReads: GithubAgentEventReads = {
  async checkRuns(repository, headSha) {
    const { owner, repo } = split(repository);
    const runs: CheckRunState[] = [];
    for (let page = 1; page <= CHECK_RUN_PAGES; page += 1) {
      const { data } = await getGithubClient().rest.checks.listForRef({
        owner,
        repo,
        ref: headSha,
        filter: 'latest',
        per_page: PAGE,
        page,
      });
      const parsed = checkRunsPage.parse(data);
      runs.push(...parsed.check_runs);
      if (runs.length >= parsed.total_count) return runs;
      if (parsed.check_runs.length < PAGE) return undefined;
    }
    return undefined;
  },
  async pullState(repository, number) {
    const { owner, repo } = split(repository);
    const data = pullStateResponse.parse(
      await getGithubClient().graphql(PULL_STATE_QUERY, {
        owner,
        name: repo,
        number,
      }),
    );
    const pull = data.repository.pullRequest;
    if (pull === null) throw new Error(`${repository}#${number} not found`);
    const { nodes, pageInfo } = pull.reviewThreads;
    return {
      openThreads: pageInfo.hasNextPage
        ? undefined
        : nodes.filter((thread) => !thread.isResolved).length,
      merge: pull.mergeStateStatus,
    };
  },
  async failedStep(repository, jobId) {
    const { owner, repo } = split(repository);
    const { data } = await getGithubClient().rest.actions.getJobForWorkflowRun({
      owner,
      repo,
      job_id: jobId,
    });
    return data.steps?.find((step) => step.conclusion === 'failure')?.name;
  },
  async pullHeadSha(repository, number) {
    return (await readPullRequestMergeability(repository, number)).head.sha;
  },
};

export interface GithubAgentEventDeps extends AgentEventRoutingDeps {
  reads: GithubAgentEventReads;
  /** Drains the orchestrator outbox, so a Work an event resumed (#3570)
   * starts now rather than at the next maintenance drain. */
  drain?: () => Promise<unknown>;
  readMergeability?: typeof readPullRequestMergeability;
}

/** The production dependencies, recording Work-target events through the
 * given orchestrator. */
export function defaultGithubAgentEventDeps(runtime: {
  orchestrator: Pick<Orchestrator, 'queueEventResume'>;
  drain: () => Promise<unknown>;
}): GithubAgentEventDeps {
  return {
    store: agentEventSubscriptionStore,
    publisher: defaultAgentEventPublisher,
    resumeWork: queueWorkEventResume(runtime.orchestrator),
    reads: githubAgentEventReads,
    drain: runtime.drain,
  };
}

export type GithubAgentEventOutcome =
  /** The delivery stands for no event, or its actor is not trusted. */
  | 'no-event'
  /** No subscription wants it: the fast path, one lookup per key. */
  | 'no-subscriber'
  /** A derived kind whose condition does not hold, or could not be read. */
  | 'not-derived'
  | 'receipt-pending'
  | 'routed';

export interface GithubAgentEventResult {
  readonly deliveryId: string;
  readonly events: readonly {
    readonly key: string;
    readonly kind: string;
    readonly outcome: GithubAgentEventOutcome;
    readonly eventId?: string;
    readonly published?: number;
  }[];
}

/** Merge states worth a word; GitHub reports UNKNOWN while it computes one. */
const MERGE_WORDS: Readonly<Record<string, string>> = {
  BEHIND: 'merge behind',
  BLOCKED: 'merge blocked',
  CLEAN: 'merge clean',
  DIRTY: 'merge conflict',
  DRAFT: 'draft',
  HAS_HOOKS: 'merge clean',
  UNSTABLE: 'merge unstable',
};

/** The end of a notice's detail. Optional: a failed read is logged and
 * leaves the event as it was. */
async function stateWords(
  repository: string,
  number: number,
  reads: GithubAgentEventReads,
): Promise<string[]> {
  try {
    const { openThreads, merge } = await reads.pullState(repository, number);
    return [
      ...(openThreads === undefined
        ? []
        : [`${openThreads} open ${openThreads === 1 ? 'thread' : 'threads'}`]),
      ...(Object.hasOwn(MERGE_WORDS, merge) ? [MERGE_WORDS[merge]] : []),
    ];
  } catch (error) {
    logger.warn(
      'agent-lcars: GitHub pull request state for %s#%d not read:',
      repository,
      number,
      error,
    );
    return [];
  }
}

/** Adds the failed step to the first failed check that is an Actions job (a
 * check run and its job share an id); another app's check has no job. */
async function withFailedStep(
  repository: string,
  failed: readonly CheckRunState[],
  reads: GithubAgentEventReads,
): Promise<{ name: string; step?: string }[]> {
  const job = failed.find((run) => run.app === 'github-actions');
  if (job === undefined) return [...failed];
  const step = await reads
    .failedStep(repository, job.id)
    .catch(() => undefined);
  return failed.map((run) => (run === job ? { name: run.name, step } : run));
}

/** A review's detail also says what the pull request still needs. */
async function withReviewState(
  candidate: GithubAgentEventCandidate,
  reads: GithubAgentEventReads,
): Promise<GithubAgentEventCandidate> {
  if (candidate.review === undefined || candidate.detail === undefined)
    return candidate;
  const { repository, number } = candidate.review;
  return {
    ...candidate,
    detail: agentEventDetail(
      candidate.detail,
      [],
      await stateWords(repository, number, reads),
    ),
  };
}

/** Completes a derived candidate with its GitHub reads (the review threads,
 * or the check runs and the PR's current head); undefined when
 * the condition does not hold. A failed read is logged and treated the same:
 * retrying a whole delivery on GitHub's behalf would put a poisoned read in
 * the shared webhook queue, and the next check or thread event reads again. */
async function derive(
  candidate: GithubAgentEventCandidate,
  read: GithubDerivedRead,
  reads: GithubAgentEventReads,
): Promise<GithubAgentEventCandidate | undefined> {
  try {
    if (read.type === 'threads-resolved') {
      const { openThreads } = await reads.pullState(
        read.repository,
        read.number,
      );
      return openThreads === 0 ? candidate : undefined;
    }
    const [head, runs] = await Promise.all([
      reads.pullHeadSha(read.repository, read.number),
      reads.checkRuns(read.repository, read.headSha),
    ]);
    // The delivery waited in a queue: a push since then makes these checks
    // an older commit's, which says nothing about the pull request now.
    if (head !== read.headSha) return undefined;
    const finished =
      runs === undefined ? undefined : finishedChecks(read.headSha, runs);
    if (finished === undefined) return undefined;
    const [failed, state] = await Promise.all([
      withFailedStep(read.repository, finished.failed, reads),
      stateWords(read.repository, read.number, reads),
    ]);
    return {
      ...candidate,
      id: finished.id,
      detail: checksDetail(failed, state),
    };
  } catch (error) {
    logger.warn(
      'agent-lcars: GitHub agent event %s for %s not derived:',
      candidate.kind,
      candidate.key,
      error,
    );
    return undefined;
  }
}

/**
 * Routes the events one GitHub delivery stands for to the subscriptions that
 * want them. Per delivery it reads each affected key's subscriptions once;
 * a derived kind's GitHub read happens only when a subscription wants that
 * kind. A routing failure is thrown after every event was tried, so the
 * caller retries the delivery; the router skips subscriptions it already
 * published an event id for.
 */
export async function routeGithubAgentEvents(
  delivery: GithubWebhookDelivery,
  deps: GithubAgentEventDeps,
  finalAttempt = false,
): Promise<GithubAgentEventResult> {
  const subscriptionsByKey = new Map<string, StoredAgentEventSubscription[]>();
  const mergeability = await mergeabilityCandidates(
    delivery,
    deps.store,
    deps.readMergeability,
    subscriptionsByKey,
  );
  const candidates = [
    ...githubAgentEventCandidates(delivery),
    ...mergeability.candidates,
  ];
  for (const key of new Set(candidates.map((candidate) => candidate.key))) {
    if (!subscriptionsByKey.has(key))
      subscriptionsByKey.set(key, await deps.store.listForKey(key));
  }

  const events: GithubAgentEventResult['events'][number][] = [];
  const failures: unknown[] = [...mergeability.failures];
  let resumeQueued = false;
  const endedSubscriptions = new Set<string>();
  for (const candidate of candidates) {
    const { key, kind } = candidate;
    const allForKey = (subscriptionsByKey.get(key) ?? []).filter(
      (s) => !endedSubscriptions.has(s.id),
    );
    const subscriptions = allForKey.filter(
      // A derived event's outcome is read below, so a `kind:outcome`
      // selector cannot rule it out yet; routing checks it once read.
      (subscription) =>
        subscriptionMatches(subscription, candidate, {
          outcomePending: candidate.derive !== undefined,
        }),
    );
    const readySubscriptions =
      candidate.derive?.type === 'checks-finished'
        ? allForKey.filter((subscription) =>
            subscriptionMatches(subscription, {
              key,
              kind: 'ready-to-merge',
            }),
          )
        : [];
    if (subscriptions.length === 0 && readySubscriptions.length === 0) {
      events.push({ key, kind, outcome: 'no-subscriber' });
      continue;
    }
    let derivedEvent: ReturnType<typeof finalizeGithubAgentEvent>;
    if (subscriptions.length > 0) {
      const derived =
        candidate.derive === undefined
          ? await withReviewState(candidate, deps.reads)
          : await derive(candidate, candidate.derive, deps.reads);
      derivedEvent =
        derived === undefined ? undefined : finalizeGithubAgentEvent(derived);
      if (derivedEvent === undefined) {
        events.push({ key, kind, outcome: 'not-derived' });
      } else {
        try {
          const routed = await routeAgentEventToSubscriptions(
            derivedEvent,
            subscriptions,
            deps,
            {
              createdCommentId: candidate.createdCommentId,
              finalAttempt,
              endedSubscriptions,
            },
          );
          if (
            routed.deliveries.some(
              (delivery) => delivery.outcome === 'resume-queued',
            )
          )
            resumeQueued = true;
          events.push({
            key,
            kind,
            outcome: routed.deliveries.some(
              (d) => d.outcome === 'receipt-pending',
            )
              ? 'receipt-pending'
              : 'routed',
            eventId: derivedEvent.id,
            published: routed.deliveries.filter(
              (delivery) => delivery.outcome === 'published',
            ).length,
          });
        } catch (error) {
          failures.push(error);
        }
      }
    }
    // GitHub decides which checks block merging. An optional check can fail
    // even when the PR is clean, and an unrelated checks-finished subscriber
    // must never change the outcome for a ready-to-merge subscriber.
    if (
      candidate.derive?.type === 'checks-finished' &&
      readySubscriptions.some((s) => !endedSubscriptions.has(s.id))
    ) {
      const read = candidate.derive;
      try {
        const pr = await (deps.readMergeability ?? readPullRequestMergeability)(
          read.repository,
          read.number,
        ).catch((error: unknown) => {
          throw mergeabilityReadError(read.repository, read.number, error);
        });
        if (pr.mergeable === null || pr.mergeable_state === 'unknown') {
          failures.push(
            new MergeabilityPendingError(read.repository, read.number),
          );
        } else if (pr.head.sha === read.headSha && isReadyToMerge(pr)) {
          const readyEvent = finalizeGithubAgentEvent(
            readyToMergeCandidate(
              read.repository,
              read.number,
              pr.head.sha,
              delivery.receivedAt,
            ),
          );
          if (readyEvent !== undefined) {
            const routed = await routeAgentEventToSubscriptions(
              readyEvent,
              readySubscriptions,
              deps,
              { finalAttempt, endedSubscriptions },
            );
            if (routed.deliveries.some((d) => d.outcome === 'resume-queued'))
              resumeQueued = true;
            events.push({
              key,
              kind: 'ready-to-merge',
              outcome: 'routed',
              eventId: readyEvent.id,
              published: routed.deliveries.filter(
                (d) => d.outcome === 'published',
              ).length,
            });
          }
        }
      } catch (error) {
        failures.push(error);
      }
    }
  }
  // A queued resume is durable already; draining only starts it sooner,
  // so a drain failure is logged, never a reason to redeliver.
  if (resumeQueued && deps.drain !== undefined)
    await deps
      .drain()
      .catch((error: unknown) =>
        logger.warn(
          'agent-lcars: outbox drain after GitHub delivery %s failed; the maintenance drain resumes the Work',
          delivery.deliveryId,
          error,
        ),
      );
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      `${failures.length} GitHub agent events for delivery ${delivery.deliveryId} failed to route`,
    );
  return { deliveryId: delivery.deliveryId, events };
}

/**
 * Hands a delivery to its own Cloud Task for {@link routeGithubAgentEvents}
 * when, by the pure mapping and the actor policy, it stands for at least one
 * event or a deploy observation. Never throws: a webhook route
 * calls this after its own handling, and an event must never fail or retry
 * admission. A failed enqueue is logged at error; the task name is fixed
 * per delivery, so a retried caller enqueues it at most once.
 */
export async function queueGithubAgentEvents(
  envelope: Pick<
    GitHubWebhookEnvelope,
    'rawBody' | 'deliveryId' | 'eventName' | 'signature'
  >,
  payload: unknown,
  enqueue: typeof enqueueGitHubAgentEvents = enqueueGitHubAgentEvents,
): Promise<'enqueued' | 'duplicate' | 'no-event' | 'failed'> {
  try {
    const candidates = githubAgentEventCandidates({
      event: envelope.eventName,
      deliveryId: envelope.deliveryId,
      payload,
      receivedAt: new Date().toISOString(),
    });
    const trigger = mergeabilityTrigger({
      event: envelope.eventName,
      deliveryId: envelope.deliveryId,
      payload,
      receivedAt: new Date().toISOString(),
    });
    if (
      candidates.length === 0 &&
      trigger === undefined &&
      !deployEvent(envelope.eventName, payload)
    )
      return 'no-event';
    return (
      await enqueue({
        ...envelope,
        ...(trigger && !trigger.readyOnly
          ? { notBefore: new Date(Date.now() + 5_000) }
          : {}),
      })
    ).outcome;
  } catch (error) {
    logger.structured(
      'error',
      'LCARS agent event enqueue failed',
      {
        component: 'lcars-agent-events',
        source: 'github',
        stage: 'enqueue',
        outcome: 'failed',
      },
      { enrich: false },
    );
    logger.error(
      'agent-lcars: GitHub agent event enqueue failed for %s/%s:',
      envelope.eventName,
      envelope.deliveryId,
      error,
    );
    return 'failed';
  }
}
