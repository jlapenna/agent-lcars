import { isLive, type Run } from './model';
import {
  parseProviderCooldown,
  type ProviderCooldown,
  providerIsCoolingDown,
} from './provider-cooldown';

/** Server-owned direct-runner admission ceilings. OpenCode protects the
 * shared inference backend; Codex has one subscription credential lease.
 * Claude remains bounded by host capacity. Claw runtimes have no ceiling
 * here: the executor runtime bounds their concurrency
 * (docs/repository-agents.md).
 *
 * OpenCode and Pi share two claims because their backend serves 8 requests at
 * once for every caller, and some callers give up after 15 s without a slot.
 * Those callers have one slot nobody else may use, so two claims cannot fill
 * the backend for them.
 * Measured 2026-12-27 with long OpenCode jobs added to normal traffic:
 * - up to 3 added (65 min): 6.8 slots used on average, all full 30% of the
 *   time, and 8 of 62 calls from one such caller gave up;
 * - up to 2 added (3 h, newer model version): 5.9 slots, full 7%, 0 of 143
 *   gave up. Output per request fell from 40.8 tokens/s with 5 requests
 *   running to 38.9 with 6 and 33.7 with 8.
 * Measure again before raising this. */
export const QUEUE_PIPELINE_MAX_LIVE_CLAIMS: Readonly<
  Record<string, number | undefined>
> = Object.freeze({
  codex: 1,
  opencode: 2,
  pi: 2,
  'inbox-summary': 3,
  'handoff-summary': 1,
});

/** Codex runs share one subscription login. A run claimed at time C cannot
 * still be executing after C + 1 h (the placement wait bound) + 2 h (the pod
 * deadline). When the login's access token expires later than C plus this
 * horizon (those 3 h plus 30 min covering Codex's 5-minute early refresh and
 * clock skew), the run can never meet a refresh: it reads a
 * refresh-token-free copy, needs no exclusive lease, and Codex is bounded
 * only by host capacity. Otherwise it takes the single exclusive lease the
 * refresh token requires. Claim admission and restore apply this to the same
 * claim time, so a run admitted without the ceiling always restores shared. */
export const CODEX_SHARED_HORIZON_MS = (3 * 60 + 30) * 60_000;

/** Whether a Codex run claimed at `claimedAt` shares the login. */
export function codexRunSharesLogin(
  refreshDueAt: string | undefined,
  claimedAt: string,
): boolean {
  return (
    refreshDueAt !== undefined &&
    Date.parse(refreshDueAt) - CODEX_SHARED_HORIZON_MS > Date.parse(claimedAt)
  );
}

/** When a provider's shared login next refreshes, recorded by the Console
 * credential broker from the authoritative lineage it reads. */
export interface ProviderCredentialWindow {
  pipeline: string;
  refreshDueAt: string;
  observedAt: string;
}

/** A missing or bad record is no evidence of a shared window: it keeps the
 * exclusive ceiling, never an unbounded one. */
export function parseCredentialWindow(
  value: unknown,
  pipeline: string,
): ProviderCredentialWindow | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (
    record['pipeline'] !== pipeline ||
    typeof record['refreshDueAt'] !== 'string' ||
    !Number.isFinite(Date.parse(record['refreshDueAt'])) ||
    typeof record['observedAt'] !== 'string' ||
    !Number.isFinite(Date.parse(record['observedAt']))
  )
    return undefined;
  return {
    pipeline,
    refreshDueAt: record['refreshDueAt'],
    observedAt: record['observedAt'],
  };
}

// These clients use the same local inference backend. Read occupancy for
// both even if an executor only has permission to claim one of them.
export function claimPeers(pipeline: string): string[] {
  return pipeline === 'pi' || pipeline === 'opencode'
    ? ['opencode', 'pi']
    : [pipeline];
}

/** The live-claim ceiling actually in force for a pipeline now. */
export function pipelineLiveClaimCeiling(
  pipeline: string,
  now: string | undefined,
  credentialWindow?: unknown,
): number | undefined {
  if (pipeline === 'codex' && now !== undefined) {
    const window = parseCredentialWindow(credentialWindow, pipeline);
    if (codexRunSharesLogin(window?.refreshDueAt, now)) return undefined;
  }
  return QUEUE_PIPELINE_MAX_LIVE_CLAIMS[pipeline];
}

/** Code reviews that may run at a time on one provider, and on all of them
 * (docs/code-review-qualification.md). The total stays below the executor's
 * five slots, so reviews alone never fill them and other work
 * finds a free one. The live-claim ceilings above still apply. */
export const MAX_ACTIVE_REVIEWS_PER_PROVIDER = 2;
export const MAX_ACTIVE_REVIEWS = 4;

/** Whether active code reviews already fill the allowance that a pipeline's
 * next review needs. Claims skip a queued review while they do, and backlog
 * metrics count it as waiting for its turn (#4443). */
export function reviewLimitReached(
  runs: readonly Run[],
): (pipeline: string) => boolean {
  const active = new Map<string, number>();
  let total = 0;
  for (const run of runs)
    if (
      isLive(run.state) &&
      run.queue?.state === 'claimed' &&
      run.params?.['mode'] === 'review'
    ) {
      active.set(run.pipeline, (active.get(run.pipeline) ?? 0) + 1);
      total++;
    }
  return (pipeline) =>
    total >= MAX_ACTIVE_REVIEWS ||
    (active.get(pipeline) ?? 0) >= MAX_ACTIVE_REVIEWS_PER_PROVIDER;
}

/** Providers that could start one more code review now. `available` are the
 * pipelines under their claim ceiling and out of cooldown; a provider with a
 * review already waiting is left out, so moved reviews never pile up. */
export function idleReviewPipelines(
  available: readonly string[],
  liveRuns: readonly Run[],
  now: string,
): string[] {
  const atReviewLimit = reviewLimitReached(liveRuns);
  return available.filter(
    (pipeline) =>
      !atReviewLimit(pipeline) &&
      !liveRuns.some(
        (run) =>
          run.pipeline === pipeline &&
          isLive(run.state) &&
          run.params?.['mode'] === 'review' &&
          run.queue?.state !== 'claimed' &&
          (run.queue?.deferredUntil === undefined ||
            run.queue.deferredUntil <= now),
      ),
  );
}

export interface ProviderQueueAdmissionStatus {
  pipeline: string;
  queued: number;
  deferred: number;
  liveClaims: number;
  eligible: number;
  maxLiveClaims?: number;
  cooldown?: ProviderCooldown;
}

export interface QueueAdmissionStatus {
  observedAt: string;
  provenance: 'orchestrator';
  providers: ProviderQueueAdmissionStatus[];
}

/** The same durable queue eligibility predicate used by claim selection.
 * Host capacity, executor grants and external credential/GitHub checks occur
 * later; an eligible run is not a promise that a worker has started. */
export function isQueueAdmissionCandidate(run: Run, now?: string): boolean {
  return (
    isLive(run.state) &&
    run.credentialOperation === undefined &&
    run.queue?.state === 'queued' &&
    (now === undefined ||
      run.queue.deferredUntil === undefined ||
      run.queue.deferredUntil <= now)
  );
}

export function projectQueueAdmissionStatus(
  runs: readonly Run[],
  cooldowns: ReadonlyMap<string, unknown>,
  pipelines: readonly string[],
  now: string,
  credentialWindows: Readonly<Record<string, unknown>> = {},
): QueueAdmissionStatus {
  if (!Number.isFinite(Date.parse(now)))
    throw new Error('Invalid observation time');
  return {
    observedAt: now,
    provenance: 'orchestrator',
    providers: [...new Set(pipelines)].map((pipeline) => {
      const live = runs.filter(
        (run) => run.pipeline === pipeline && isLive(run.state),
      );
      const queued = live.filter((run) => run.queue?.state === 'queued');
      const candidates = queued.filter((run) =>
        isQueueAdmissionCandidate(run, now),
      );
      const liveClaims = live.filter(
        (run) => run.queue?.state === 'claimed',
      ).length;
      const occupied =
        claimPeers(pipeline).length === 1
          ? liveClaims
          : runs.filter(
              (run) =>
                claimPeers(pipeline).includes(run.pipeline) &&
                isLive(run.state) &&
                run.queue?.state === 'claimed',
            ).length;
      const maxLiveClaims = pipelineLiveClaimCeiling(
        pipeline,
        now,
        credentialWindows[pipeline],
      );
      const cooldown = parseProviderCooldown(cooldowns.get(pipeline), pipeline);
      return {
        pipeline,
        queued: queued.length,
        deferred: queued.length - candidates.length,
        liveClaims,
        eligible:
          providerIsCoolingDown(cooldown, now) ||
          (maxLiveClaims !== undefined && occupied >= maxLiveClaims)
            ? 0
            : candidates.length,
        ...(maxLiveClaims === undefined ? {} : { maxLiveClaims }),
        ...(cooldown === undefined ? {} : { cooldown }),
      };
    }),
  };
}
