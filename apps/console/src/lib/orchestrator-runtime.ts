import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  type Clock,
  DEFAULT_REVIEW_ROUNDS_PER_HOUR,
  FirestoreScheduleStore,
  FirestoreStore,
  Orchestrator,
  type ScheduleStore,
} from '@agent-lcars/orchestrator';
import { isE2eTesting, required } from '@agent-lcars/util-server';
import { type DocumentData, Firestore } from '@google-cloud/firestore';

import { anchorSessionReads } from '@/lib/anchor-sessions';
import { claudeHasQuota, claudeQuotaLoginStore } from '@/lib/claude-quota';
import { codexAuthStore } from '@/lib/codex-auth-store';
import { recoverCodexCredentialOperations } from '@/lib/codex-credential-operations';
import { codexHasQuota } from '@/lib/codex-quota';
import {
  createDispatchTokenProvider,
  createReviewerTokenProvider,
  type DispatchTokenProvider,
  lazyDispatchTokenProvider,
  ORCHESTRATOR_GITHUB_PERMISSIONS,
} from '@/lib/github-app-tokens';
import { issueTracker } from '@/lib/issue-trackers';
import { drainOutbox } from '@/lib/orchestrator-dispatch';
import type { OrchestratorRouteDeps } from '@/lib/orchestrator-routes';
import { dispatchSessionExpiry } from '@/lib/session-expiry';
import {
  providerFallbackAuthority,
  readReviewQueueHolds,
} from '@/lib/work-provider-fallback';
import { sessionDocsForRuns } from '@/lib/work-sessions';

import { maintainFactory } from './factory-runtime';
import { registerMerge } from './factory-store';
import { reconcileFleetTriage } from './fleet-triage-work';
import { withdrawApprovalOrBlock } from './github-review-dismissal';
import {
  type DismissedLcarsApproval,
  recoverStaleLcarsApproval,
  type StaleApprovalAttempt,
} from './github-stale-review-recovery';
import { executeSummaries } from './inbox-summary-work';
import { observeJobCredentials } from './job-secrets-runtime';
import {
  readPullRequestReviewState,
  reconcileMergedPullRequestConflicts,
  reconcileOpenPullRequestRemediations,
  reconcilePullRequestRemediation,
} from './pr-remediation';
import { labelStoreReads } from './read-accounting';
import { observeRepositoryAgents } from './repository-agents-runtime';
import {
  maintainRepositoryJobs,
  refreshRepositoryJobs,
  repositoryJobs,
} from './repository-jobs-runtime';
import { awaitingForm } from './work-form';
import { workGrants } from './work-grants';
import { reconcileWorkflows } from './workflow-engine';

/**
 * Builds the orchestrator's real runtime dependencies -- a Firestore-backed
 * store, the orchestrator itself wired to a real clock, and the outbox
 * drain bound to a per-repo dispatch token provider. Memoized at module
 * scope so every route handler invoked within one running server instance
 * shares the same store connection rather than opening a new one per
 * request.
 *
 * `PROJECT_ID` and `DISPATCH_FIRESTORE_DATABASE_ID` are already deployed in
 * apphosting.yaml (see hosted-webhook-queue.ts for the same `PROJECT_ID`
 * read pattern). The token provider is rebuilt from `process.env` on every
 * drain (see `createDispatchTokenProvider` in `github-app-tokens.ts`)
 * rather than captured once, so a rotated `AGENT_LCARS_APP_PRIVATE_KEY`
 * secret still takes effect without a restart, at the cost of re-parsing
 * that key and reconstructing the (still per-repo-caching)
 * `AppInstallationTokenProvider` each call instead of reusing one across
 * drains.
 */

const utcClock: Clock = { now: () => new Date().toISOString() };

/** The route dependencies, plus the change listener only Firestore offers. */
type OrchestratorRuntime = OrchestratorRouteDeps &
  Pick<FirestoreStore, 'watchRun'>;

let cached: OrchestratorRuntime | undefined;
let cachedScheduleStore: ScheduleStore | undefined;
let approvalRecoveryReceipts: Firestore | undefined;

function approvalRecoveryReceipt(repo: string, number: number, head: string) {
  approvalRecoveryReceipts ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  });
  return approvalRecoveryReceipts
    .collection('github-stale-approval-recoveries')
    .doc(encodeURIComponent(`${repo.toLowerCase()}#${number}:${head}`));
}

function staleApprovalAttempt(
  data: DocumentData | undefined,
): StaleApprovalAttempt | undefined {
  const restoreTargets = data?.['restoreTargets'];
  return typeof data?.['reviewId'] === 'number' &&
    typeof data['base'] === 'string' &&
    typeof data['mergeBase'] === 'string' &&
    (typeof data['previousRetargetId'] === 'string' ||
      data['previousRetargetId'] === null)
    ? {
        reviewId: data['reviewId'],
        base: data['base'],
        mergeBase: data['mergeBase'],
        previousRetargetId: data['previousRetargetId'],
        refreshed: data['refreshed'] === true,
        restoreTargets: Array.isArray(restoreTargets)
          ? restoreTargets.filter(
              (target): target is string => typeof target === 'string',
            )
          : [],
      }
    : undefined;
}

async function reconcileStaleApproval(
  input: DismissedLcarsApproval,
  trigger: 'webhook' | 'open-sweep' = 'webhook',
) {
  const receipt = approvalRecoveryReceipt(input.repo, input.number, input.head);
  return recoverStaleLcarsApproval(
    {
      ...orchestratorGithubRuntimeDeps(process.env),
      trigger,
      claim: async (refresh) => {
        try {
          await receipt.create(refresh);
          return true;
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 6
          )
            return false;
          throw error;
        }
      },
      claimRestore: (previous, target) =>
        receipt.firestore.runTransaction(async (transaction) => {
          const snapshot = staleApprovalAttempt(
            (await transaction.get(receipt)).data(),
          );
          if (
            snapshot === undefined ||
            snapshot.refreshed ||
            snapshot.restoreTargets.length !== previous.length ||
            snapshot.restoreTargets.some(
              (base, index) => base !== previous[index],
            )
          ) {
            return false;
          }
          transaction.update(receipt, {
            restoreTargets: [...previous, target],
          });
          return true;
        }),
      readAttempt: async () =>
        staleApprovalAttempt((await receipt.get()).data()),
      recordRefresh: async (mergeBase) => {
        await receipt.update({ mergeBase, refreshed: true });
      },
    },
    input,
  );
}

async function readStaleApprovalRefresh(
  repo: string,
  number: number,
  head: string,
) {
  const attempt = staleApprovalAttempt(
    (await approvalRecoveryReceipt(repo, number, head).get()).data(),
  );
  if (attempt === undefined || attempt.refreshed) return attempt;
  // A write can succeed without a response or show stale readback briefly.
  // Reconcile persisted attempts in the existing periodic review check.
  return (await reconcileStaleApproval(
    {
      repo,
      number,
      head,
      reviewId: attempt.reviewId,
      base: attempt.base,
    },
    'open-sweep',
  ))
    ? staleApprovalAttempt(
        (await approvalRecoveryReceipt(repo, number, head).get()).data(),
      )
    : undefined;
}

/** Same memoization pattern as {@link createOrchestratorRuntime}: one
 *  Firestore-backed schedule store per running server instance. A separate
 *  cache -- not folded into `OrchestratorRouteDeps` -- because a schedule
 *  is not a `Task` (see `schedule-store.ts`). */
export function createScheduleStore(): ScheduleStore {
  cachedScheduleStore ??= new FirestoreScheduleStore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  });
  return cachedScheduleStore;
}

interface OrchestratorGithubRuntimeDeps {
  tokens: DispatchTokenProvider;
  reviewerTokens: DispatchTokenProvider;
  githubApiBaseUrl?: string;
}

/**
 * Keeps the orchestrator on the same local GitHub fixture boundary as the
 * console's Octokit client. Production still constructs and validates the
 * GitHub App provider eagerly; only the explicitly configured E2E fixture
 * URL selects the inert placeholder token.
 */
export function orchestratorGithubRuntimeDeps(
  env: Record<string, string | undefined>,
): OrchestratorGithubRuntimeDeps {
  const fixtureBaseUrl = env['AGENT_CONSOLE_GITHUB_API_BASE_URL']?.trim();
  return fixtureBaseUrl
    ? {
        tokens: { tokenFor: async () => 'e2e-fixture-token' },
        reviewerTokens: { tokenFor: async () => 'e2e-fixture-reviewer-token' },
        githubApiBaseUrl: fixtureBaseUrl,
      }
    : {
        tokens: createDispatchTokenProvider(
          env,
          ORCHESTRATOR_GITHUB_PERMISSIONS,
        ),
        reviewerTokens: lazyDispatchTokenProvider(() =>
          createReviewerTokenProvider(env),
        ),
      };
}

export function createOrchestratorRuntime(): OrchestratorRuntime {
  if (cached !== undefined) return cached;

  const reviewRounds = Number(
    process.env['AGENT_LCARS_REVIEW_ROUNDS_PER_HOUR'] ??
      DEFAULT_REVIEW_ROUNDS_PER_HOUR,
  );
  // Invalid configuration closes the review budget without blocking other claims.
  // Reads are labelled by store method for read accounting (read-accounting.ts).
  const store = labelStoreReads(
    new FirestoreStore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
      reviewRoundsPerHour:
        Number.isSafeInteger(reviewRounds) && reviewRounds >= 0
          ? reviewRounds
          : 0,
    }),
  );
  const orchestrator = new Orchestrator(
    store,
    utcClock,
    providerFallbackAuthority,
  );

  const endReturnedProviderHolds = async () => {
    // Settle both before rerouting: a Codex failure must not end the request
    // while Claude is still saving a rotated login.
    const results = await Promise.allSettled([
      orchestrator.endProviderHoldWhenQuotaReturns('codex', () =>
        codexHasQuota(codexAuthStore('agent-lcars-codex-auth')),
      ),
      orchestrator.endProviderHoldWhenQuotaReturns('claude', () =>
        claudeHasQuota(claudeQuotaLoginStore('agent-lcars-codex-auth')),
      ),
    ]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  };

  cached = {
    store,
    watchRun: (...args) => store.watchRun(...args),
    orchestrator,
    sessionDocsForRuns,
    reconcileIssueTriage: (anchor, deleted) =>
      reconcileFleetTriage({ store, orchestrator }, anchor, deleted),
    ...(isE2eTesting()
      ? {}
      : {
          registerFactoryMerge: registerMerge,
          executeFactory: (deadline) =>
            maintainFactory(createOrchestratorRuntime(), deadline),
          recoverStaleLcarsApproval: async (input) => {
            if (await reconcileStaleApproval(input)) {
              await cached?.reconcilePullRequestRemediation?.({
                repo: input.repo,
                issue: input.number,
              });
            }
          },
          reconcilePullRequestRemediation: (anchor, options) => {
            const runtime = createOrchestratorRuntime();
            const github = orchestratorGithubRuntimeDeps(process.env);
            return reconcilePullRequestRemediation(
              {
                store,
                orchestrator,
                drain: runtime.drain,
                endReturnedProviderHolds,
                ...anchorSessionReads,
                readStaleApprovalRefresh,
                ...github,
              },
              anchor,
              options,
            );
          },
          reconcileMergedPullRequestConflicts: (input) => {
            const runtime = createOrchestratorRuntime();
            const github = orchestratorGithubRuntimeDeps(process.env);
            return reconcileMergedPullRequestConflicts(
              {
                store,
                orchestrator,
                drain: runtime.drain,
                endReturnedProviderHolds,
                ...anchorSessionReads,
                readStaleApprovalRefresh,
                ...github,
              },
              input,
            );
          },
          readPullRequestReviewState: (anchor, options) =>
            readPullRequestReviewState(
              orchestratorGithubRuntimeDeps(process.env),
              anchor,
              options?.includePausedReviewWait ? { store } : undefined,
            ),
          reconcileOpenPullRequestRemediations: (deadline) => {
            const runtime = createOrchestratorRuntime();
            const github = orchestratorGithubRuntimeDeps(process.env);
            return reconcileOpenPullRequestRemediations(
              {
                store,
                orchestrator,
                drain: runtime.drain,
                endReturnedProviderHolds,
                ...anchorSessionReads,
                readStaleApprovalRefresh,
                ...github,
              },
              deadline,
            );
          },
        }),
    refreshRepositoryJobs: async (deadline) => {
      await refreshRepositoryJobs(deadline, createOrchestratorRuntime());
    },
    executeRepositoryJobs: async (deadline, refreshed) => {
      await maintainRepositoryJobs(
        deadline,
        createOrchestratorRuntime(),
        refreshed,
      );
    },
    observeDreams: async () =>
      repositoryJobs(createOrchestratorRuntime()).dreamSuccesses(),
    observeJobCredentials,
    observeRepositoryAgents,
    executeModelWork: (deadline) =>
      executeSummaries(createOrchestratorRuntime(), undefined, deadline),
    endReturnedProviderHolds,
    readReviewQueueHolds: (now) => readReviewQueueHolds(store, now),
    recoverCredentialOperations: () =>
      recoverCodexCredentialOperations({
        store,
        orchestrator,
        codexAuth: codexAuthStore('agent-lcars-codex-auth'),
        now: () => new Date(),
      }),
    loadIssueLifecycle: (anchor, repository) => {
      const github = orchestratorGithubRuntimeDeps(process.env);
      return issueTracker(github).lifecycle(anchor, repository);
    },
    expireItemSessions: async (workId: string) => {
      try {
        await dispatchSessionExpiry(
          orchestratorGithubRuntimeDeps(process.env),
          workId,
        );
      } catch (error) {
        logger.error(
          'agent-lcars: session expiry dispatch failed for work item %s; its sessions keep no expiry until work-session-expiry.yml runs for it:',
          workId,
          error,
        );
      }
    },
    dismissPullRequestReview: async ({ repo, number, reviewId, message }) => {
      const github = orchestratorGithubRuntimeDeps(process.env);
      await withdrawApprovalOrBlock({
        apiBaseUrl: github.githubApiBaseUrl ?? 'https://api.github.com',
        repo,
        number,
        reviewId,
        message,
        reviewerToken: await github.reviewerTokens.tokenFor(repo),
        labelToken: () => github.tokens.tokenFor(repo),
      });
    },
    reconcileWorkflows: (deadline) =>
      reconcileWorkflows(
        store,
        workGrants(),
        undefined,
        deadline,
        cached?.expireItemSessions,
      ),
    drain: (limit?: number) => {
      const github = orchestratorGithubRuntimeDeps(process.env);
      return drainOutbox(
        {
          store,
          orchestrator,
          sessionDocsForRuns,
          awaitingForm,
          ...(cached?.expireItemSessions === undefined
            ? {}
            : { expireItemSessions: cached.expireItemSessions }),
          ...github,
          reconcileWorkflows: (workId) =>
            reconcileWorkflows(
              store,
              workGrants(),
              workId,
              undefined,
              cached?.expireItemSessions,
            ),
        },
        limit,
      );
    },
  };
  return cached;
}
