import 'server-only';

import { parseAgentEventKey } from '@agent-lcars/work';
import { z } from 'zod';

import {
  MergeabilityPendingError,
  mergeabilityReadError,
} from './agent-event-failures';
import type { AgentEventSubscriptionStore } from './agent-event-store';
import {
  type GithubAgentEventCandidate,
  githubAgentEventCandidates,
  type GithubWebhookDelivery,
  trustedGitHubSender,
} from './github-agent-events';
import { getGithubClient } from './github-client';

const triggerPayload = z.object({
  repository: z.object({ full_name: z.string() }),
  sender: z.object({ login: z.string() }).optional(),
  ref: z.string().optional(),
  deleted: z.boolean().optional(),
  action: z.string().optional(),
  changes: z
    .object({ base: z.object({ ref: z.unknown().optional() }).optional() })
    .optional(),
  pull_request: z
    .object({
      number: z.number().int().positive(),
      user: z.object({ login: z.string().optional() }).nullable().optional(),
      author_association: z.string().optional(),
    })
    .optional(),
});

/** A signed push to a repository branch required write access. For PR head
 * changes, reuse the existing actor policy before reading mergeability. */
export function mergeabilityTrigger(delivery: GithubWebhookDelivery):
  | {
      repository: string;
      actor?: string;
      baseRef?: string;
      key?: string;
      /** True for events that cannot introduce a conflict/behind state but
       * can clear the last merge gate (`ready-to-merge`). */
      readyOnly?: boolean;
    }
  | undefined {
  const parsed = triggerPayload.safeParse(delivery.payload);
  if (!parsed.success) return undefined;
  const payload = parsed.data;
  const repository = payload.repository.full_name.toLowerCase();
  if (!parseAgentEventKey(`github:pr:${repository}#1`).ok) return undefined;
  const actor = payload.sender?.login;
  if (delivery.event === 'push') {
    if (payload.deleted || !payload.ref?.startsWith('refs/heads/'))
      return undefined;
    return {
      repository,
      ...(actor ? { actor } : {}),
      baseRef: payload.ref.slice('refs/heads/'.length),
    };
  }
  if (delivery.event === 'pull_request') {
    if (
      (payload.action === 'edited' &&
        payload.changes?.base?.ref !== undefined) ||
      payload.action === 'ready_for_review'
    ) {
      const pr = payload.pull_request;
      if (
        pr === undefined ||
        !trustedGitHubSender(actor, {
          login: pr.user?.login,
          association: pr.author_association,
        })
      )
        return undefined;
      const key = parseAgentEventKey(`github:pr:${repository}#${pr.number}`);
      if (!key.ok) return undefined;
      return {
        repository,
        key: key.value.key,
        ...(actor ? { actor } : {}),
        ...(payload.action === 'ready_for_review' ? { readyOnly: true } : {}),
      };
    }
  }
  const candidates = githubAgentEventCandidates(delivery);
  const mergeCandidate = candidates.find(
    ({ kind }) => kind === 'pushed' || kind === 'reopened',
  );
  if (mergeCandidate !== undefined) {
    return {
      repository,
      key: mergeCandidate.key,
      ...(mergeCandidate.actor ? { actor: mergeCandidate.actor } : {}),
    };
  }
  const readyCandidate = candidates.find(
    ({ kind, detail }) =>
      (kind === 'review' && detail === 'approved') ||
      (kind === 'thread' && detail === 'resolved') ||
      (kind === 'auto-merge' && detail === 'disabled'),
  );
  return readyCandidate === undefined
    ? undefined
    : {
        repository,
        key: readyCandidate.key,
        ...(readyCandidate.actor ? { actor: readyCandidate.actor } : {}),
        readyOnly: true,
      };
}

const pullRequestState = z.object({
  state: z.string(),
  draft: z.boolean().optional(),
  head: z.object({ sha: z.string() }),
  base: z.object({ ref: z.string(), sha: z.string() }),
  mergeable: z.boolean().nullable(),
  mergeable_state: z.string(),
  auto_merge: z.unknown().nullable().optional(),
});
export type PullRequestMergeability = z.infer<typeof pullRequestState>;
export async function readPullRequestMergeability(
  repository: string,
  number: number,
): Promise<PullRequestMergeability> {
  const [owner, repo] = repository.split('/');
  const { data } = await getGithubClient().rest.pulls.get({
    owner,
    repo,
    pull_number: number,
  });
  return pullRequestState.parse(data);
}

/** True when an open, non-draft PR is clean to merge and has no auto-merge
 * armed to land it automatically. */
export function isReadyToMerge(pr: PullRequestMergeability): boolean {
  return (
    pr.state === 'open' &&
    !pr.draft &&
    pr.mergeable_state === 'clean' &&
    (pr.auto_merge === null || pr.auto_merge === undefined)
  );
}

/** Stable per-head candidate so bursts across review/checks/threads coalesce
 * into a single `ready-to-merge` notice. */
export function readyToMergeCandidate(
  repository: string,
  number: number,
  headSha: string,
  occurredAt: string,
  actor?: string,
): GithubAgentEventCandidate {
  return {
    id: `github.ready-to-merge.${headSha}`,
    key: `github:pr:${repository.toLowerCase()}#${number}`,
    kind: 'ready-to-merge',
    occurredAt,
    link: `https://github.com/${repository}/pull/${number}`,
    ...(actor ? { actor } : {}),
  };
}

/** Expand a base push to only subscribed PRs targeting that branch. One read
 * per PR, regardless of subscriber count. The durable task retries unknown
 * mergeability, since GitHub computes it asynchronously and emits no event
 * when it finishes. No polling process or unrelated PR scan is needed. */
export async function mergeabilityCandidates(
  delivery: GithubWebhookDelivery,
  store: AgentEventSubscriptionStore,
  read: typeof readPullRequestMergeability = readPullRequestMergeability,
  subscriptionsByKey?: Map<
    string,
    Awaited<ReturnType<AgentEventSubscriptionStore['listForKey']>>
  >,
): Promise<{
  candidates: GithubAgentEventCandidate[];
  /** One per PR whose state is not known yet; any means retry. */
  failures: unknown[];
}> {
  const trigger = mergeabilityTrigger(delivery);
  if (trigger === undefined) return { candidates: [], failures: [] };
  let subscriptions: Awaited<
    ReturnType<AgentEventSubscriptionStore['listForKey']>
  >;
  if (trigger.key === undefined) {
    subscriptions = await store.listForKeyPrefix(
      `github:pr:${trigger.repository}#`,
    );
  } else {
    const cached = subscriptionsByKey?.get(trigger.key);
    if (cached !== undefined) {
      subscriptions = cached;
    } else {
      subscriptions = await store.listForKey(trigger.key);
      subscriptionsByKey?.set(trigger.key, subscriptions);
    }
  }
  // A base-branch push can only introduce a conflict or behind state, never
  // make a PR newly ready to merge.
  const checkReady = trigger.baseRef === undefined;
  const wantsMergeability = new Set<string>();
  const wantsReady = new Set<string>();
  for (const { key, kinds } of subscriptions) {
    if (
      !trigger.readyOnly &&
      (!kinds || kinds.includes('conflict') || kinds.includes('behind'))
    )
      wantsMergeability.add(key);
    if (checkReady && (!kinds || kinds.includes('ready-to-merge')))
      wantsReady.add(key);
  }
  const keys = new Set([...wantsMergeability, ...wantsReady]);
  const candidates: GithubAgentEventCandidate[] = [];
  const failures: unknown[] = [];
  for (const key of keys) {
    const number = Number(key.slice(key.lastIndexOf('#') + 1));
    let pr: PullRequestMergeability;
    try {
      pr = await read(trigger.repository, number);
    } catch (error) {
      failures.push(mergeabilityReadError(trigger.repository, number, error));
      continue;
    }
    if (
      pr.state !== 'open' ||
      (trigger.baseRef !== undefined && pr.base.ref !== trigger.baseRef)
    )
      continue;
    if (pr.mergeable === null || pr.mergeable_state === 'unknown') {
      failures.push(new MergeabilityPendingError(trigger.repository, number));
      continue;
    }
    if (wantsMergeability.has(key)) {
      const kind =
        pr.mergeable === false
          ? 'conflict'
          : pr.mergeable_state === 'behind'
            ? 'behind'
            : undefined;
      if (kind !== undefined) {
        candidates.push({
          id: `github.${delivery.deliveryId}.${number}.${kind}`,
          key,
          kind,
          occurredAt: delivery.receivedAt,
          link: `https://github.com/${trigger.repository}/pull/${number}`,
          ...(trigger.actor ? { actor: trigger.actor } : {}),
        });
      }
    }
    if (wantsReady.has(key) && isReadyToMerge(pr)) {
      candidates.push(
        readyToMergeCandidate(
          trigger.repository,
          number,
          pr.head.sha,
          delivery.receivedAt,
          trigger.actor,
        ),
      );
    }
  }
  return { candidates, failures };
}
