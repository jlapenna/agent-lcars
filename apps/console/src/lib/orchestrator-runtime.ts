import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  type Clock,
  FirestoreScheduleStore,
  FirestoreStore,
  Orchestrator,
  type ScheduleStore,
} from '@agent-lcars/orchestrator';
import { isE2eTesting, required } from '@agent-lcars/util-server';

import { dispatchAutomergeReconcile } from '@/lib/automerge-dispatch';
import { codexAuthStore } from '@/lib/codex-auth-store';
import { recoverCodexCredentialOperations } from '@/lib/codex-credential-operations';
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
import { providerFallbackAuthority } from '@/lib/work-provider-fallback';
import { sessionDocsForRuns } from '@/lib/work-sessions';

import { reconcileFleetTriage } from './fleet-triage-work';
import { dismissGithubReview } from './github-review-dismissal';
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
import { maintainRepositoryJobs } from './repository-jobs-runtime';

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

let cached: OrchestratorRouteDeps | undefined;
let cachedScheduleStore: ScheduleStore | undefined;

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

export function createOrchestratorRuntime(): OrchestratorRouteDeps {
  if (cached !== undefined) return cached;

  // Reads are labelled by store method for read accounting (read-accounting.ts).
  const store = labelStoreReads(
    new FirestoreStore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    }),
  );
  const orchestrator = new Orchestrator(
    store,
    utcClock,
    providerFallbackAuthority,
  );

  cached = {
    store,
    orchestrator,
    reconcileIssueTriage: (anchor, deleted) =>
      reconcileFleetTriage({ store, orchestrator }, anchor, deleted),
    ...(isE2eTesting()
      ? {}
      : {
          reconcilePullRequestRemediation: (anchor, options) => {
            const runtime = createOrchestratorRuntime();
            const github = orchestratorGithubRuntimeDeps(process.env);
            return reconcilePullRequestRemediation(
              {
                store,
                orchestrator,
                drain: runtime.drain,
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
                ...github,
              },
              input,
            );
          },
          readPullRequestReviewState: (anchor) =>
            readPullRequestReviewState(
              orchestratorGithubRuntimeDeps(process.env),
              anchor,
            ),
          reconcileOpenPullRequestRemediations: (deadline) => {
            const runtime = createOrchestratorRuntime();
            const github = orchestratorGithubRuntimeDeps(process.env);
            return reconcileOpenPullRequestRemediations(
              {
                store,
                orchestrator,
                drain: runtime.drain,
                ...github,
              },
              deadline,
            );
          },
        }),
    executeRepositoryJobs: async (deadline) => {
      await maintainRepositoryJobs(deadline, createOrchestratorRuntime());
    },
    observeJobCredentials,
    observeRepositoryAgents,
    executeModelWork: (deadline) =>
      executeSummaries(createOrchestratorRuntime(), undefined, deadline),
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
      const token = await github.reviewerTokens.tokenFor(repo);
      const pull = `${github.githubApiBaseUrl ?? 'https://api.github.com'}/repos/${repo}/pulls/${number}`;
      const headers = {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      };
      try {
        await dismissGithubReview(pull, reviewId, message, headers);
      } catch (error) {
        // A review that is no longer an approval (already dismissed, or
        // dismissed as stale by a push) needs nothing more. Only a still
        // counted approval is worth a retry of the delivery.
        const current = await fetch(`${pull}/reviews/${reviewId}`, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        const state = current?.ok
          ? ((await current.json().catch(() => ({}))) as { state?: string })
              .state
          : undefined;
        if (state !== undefined && state !== 'APPROVED') return;
        if (
          error instanceof Error &&
          /\((4\d\d)\)/u.test(error.message) &&
          state === 'APPROVED'
        ) {
          // GitHub refuses the reviewer App (for example a dismissal
          // restriction): retrying cannot change that. Say so loudly.
          logger.error(
            'agent-lcars: could not withdraw fleet approval %s on %s#%s; it still counts toward the review gate: %s',
            reviewId,
            repo,
            number,
            error.message,
          );
          return;
        }
        throw error;
      }
    },
    reconcileAutomerge: async (repo: string, ref: string) => {
      const outcome = await dispatchAutomergeReconcile(
        orchestratorGithubRuntimeDeps(process.env),
        repo,
        ref,
      );
      logger.info(
        'agent-lcars: auto-merge sweep %s for %s after an approval',
        outcome,
        repo,
      );
    },
    drain: (limit?: number) => {
      const github = orchestratorGithubRuntimeDeps(process.env);
      return drainOutbox(
        {
          store,
          orchestrator,
          sessionDocsForRuns,
          ...(cached?.expireItemSessions === undefined
            ? {}
            : { expireItemSessions: cached.expireItemSessions }),
          ...github,
        },
        limit,
      );
    },
  };
  return cached;
}
