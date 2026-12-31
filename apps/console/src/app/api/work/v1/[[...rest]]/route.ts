import 'server-only';

import { after } from 'next/server';
import type { Session } from 'next-auth';

import { auth } from '@/auth';
import {
  defaultAgentEventPublisher,
  routeAgentEvent,
  routeAgentEventToSubscriptions,
} from '@/lib/agent-event-routing';
import { agentEventSubscriptionStore } from '@/lib/agent-event-store';
import { createAgentEventsHandler } from '@/lib/agent-event-subscriptions-router';
import { anchorSessionReads } from '@/lib/anchor-sessions';
import { createArtifactsHandler } from '@/lib/artifacts-router';
import { artifactStore } from '@/lib/artifacts-store';
import { codexAuthStore } from '@/lib/codex-auth-store';
import { createConsoleHandler } from '@/lib/console-router';
import { consoleViewer } from '@/lib/console-viewer';
import { costBudgetResponse } from '@/lib/cost-budget-readout';
import { getDecisionSnoozeStore } from '@/lib/decision-snooze-store';
import { controlPlaneRepositories } from '@/lib/deployment';
import {
  githubActionsWorkSubject,
  verifyWorkApiOidcToken,
} from '@/lib/github-actions-oidc';
import {
  createDispatchTokenProvider,
  createReviewerTokenProvider,
  DIRECT_RUNNER_PERMISSIONS,
  lazyDispatchTokenProvider,
  ORCHESTRATOR_GITHUB_PERMISSIONS,
  READ_ONLY_RUNNER_PERMISSIONS,
  REVIEWER_RUN_PERMISSIONS,
  REVIEWER_THREAD_PERMISSIONS,
} from '@/lib/github-app-tokens';
import { hookSourceRegistry } from '@/lib/hook-event-source';
import { jobRunSubject } from '@/lib/job-run-auth';
import { jobSecretsHttp } from '@/lib/job-secrets-http';
import {
  createOrchestratorRuntime,
  createScheduleStore,
} from '@/lib/orchestrator-runtime';
import { publishOutlineSourceJob } from '@/lib/outline-event-source';
import { outlineEventStore } from '@/lib/outline-event-store';
import { repositoryJobsHttp } from '@/lib/repository-jobs-http';
import { repositoryJobs } from '@/lib/repository-jobs-runtime';
import { runControlStream } from '@/lib/run-control-stream';
import { createRunsHandler } from '@/lib/runs-router';
import { sessionAttentionStore } from '@/lib/session-attention-store';
import { sessionFileResponse } from '@/lib/session-files';
import { sessionMessageStore } from '@/lib/session-message-store';
import {
  authenticateWorkRequest,
  googleIdTokenVerifier,
  rawBearerToken,
} from '@/lib/work-auth';
import { workRequestForbiddenReason } from '@/lib/work-authorization';
import { queueWorkEventResume } from '@/lib/work-event-resume';
import { awaitingForm } from '@/lib/work-form';
import { workGrants } from '@/lib/work-grants';
import {
  interactionsHandler,
  reconcileInteractions,
  resumeEarlyAnswer,
} from '@/lib/work-interactions-router';
import { createWorkHandler } from '@/lib/work-router';
import {
  readSessionDoc,
  sessionDocsForRuns,
  sessionForResume,
  sessionsForRuns,
} from '@/lib/work-sessions';

/** The `servers` URL in the generated OpenAPI document, and the prefix
 *  proxy.ts allow-lists (as `/api/work/v1/` -- see the comment there for
 *  why that list needs the trailing slash and oRPC's matcher does not:
 *  `matchesHttpPathPrefix` is segment-aware, a bare `startsWith` is not). */
const PREFIX = '/api/work/v1';

const handler = createWorkHandler();
const runsHandler = createRunsHandler();
const agentEventsHandler = createAgentEventsHandler();
const artifactsHandler = createArtifactsHandler();
const consoleHandler = createConsoleHandler();
const verifyGoogleIdToken = googleIdTokenVerifier(
  process.env['AGENT_LCARS_WORK_AUDIENCE'] ?? 'agent-lcars-work',
);

/**
 * Single entry point for the whole items + runs API: oRPC's OpenAPI
 * handler does the routing from each contract, so this catch-all only has
 * to resolve the caller and hand over the request.
 *
 * Authentication happens here (it needs the Request and the Auth.js
 * session); authorization is each router's own middleware (`workRouter`'s
 * `operator`, `runsRouter`'s `executor` and per-route token check), which
 * is why the proxy allow-lists this prefix -- the proxy's cookie check
 * would otherwise 401 every bearer-token caller before oRPC saw it.
 *
 * `items` and `runs` are two different oRPC routers with different
 * `$context` shapes, so they are tried in sequence against the same
 * `Request` object rather than merged into one router. This is safe: oRPC's
 * `OpenAPIHandler` (`@orpc/server`'s `FetchHandler`) wraps the incoming
 * `Request` via `@standardserver/fetch`'s `toStandardLazyRequest` --
 * `headers` is a lazy getter and `resolveBody` is a function, not an
 * eagerly-read value. A `.handle()` call that returns `{ matched: false }`
 * never calls `resolveBody`, so `runsHandler.handle(request, ...)` failing
 * to match leaves the body stream untouched for `handler.handle(request,
 * ...)` to read next. No `request.clone()` needed.
 */
async function handle(request: Request): Promise<Response> {
  const bearerToken = rawBearerToken(request);
  let viewerLogin: string | undefined;
  let session: Session | null | undefined;
  const principal = await authenticateWorkRequest(request, {
    verifyGoogleIdToken,
    verifyGithubActionsWorkOidcToken: async (token) => {
      const identity = await verifyWorkApiOidcToken(
        token,
        controlPlaneRepositories(),
      );
      return {
        repository: identity.repository,
        subject: githubActionsWorkSubject(identity.repository),
      };
    },
    jobRunSubject: (token, runId) => {
      const runtime = createOrchestratorRuntime();
      return jobRunSubject(token, runId, {
        readRun: (id) => runtime.store.readRun(id),
        jobs: () => repositoryJobs(runtime),
        now: () => new Date(),
      });
    },
    session: async () => {
      session = await auth();
      viewerLogin = session?.user?.login;
      return session;
    },
    grants: workGrants,
  });

  const forbidden = workRequestForbiddenReason(
    request,
    principal,
    Boolean(session?.user),
  );
  if (forbidden !== undefined)
    return withNoStore(Response.json({ error: forbidden }, { status: 403 }));

  if (new URL(request.url).pathname === `${PREFIX}/costs/budget`)
    return withNoStore(await costBudgetResponse(request, principal));

  const pathname = new URL(request.url).pathname;
  if (
    pathname === `${PREFIX}/credentials` ||
    pathname.startsWith(`${PREFIX}/credentials/`)
  )
    return withNoStore(await jobSecretsHttp(request, principal));
  if (pathname === `${PREFIX}/jobs` || pathname.startsWith(`${PREFIX}/jobs/`))
    return withNoStore(await repositoryJobsHttp(request, principal));
  const runtime = createOrchestratorRuntime();
  if (
    pathname === `${PREFIX}/artifacts` ||
    pathname.startsWith(`${PREFIX}/artifacts/`) ||
    pathname === `${PREFIX}/events/artifacts` ||
    /^\/api\/work\/v1\/runs\/[^/]+\/artifacts$/u.test(pathname)
  ) {
    const artifactsResult = await artifactsHandler.handle(request, {
      prefix: PREFIX,
      context: {
        ...(principal === undefined ? {} : { principal }),
        ...(viewerLogin === undefined ? {} : { viewerLogin }),
        ...(bearerToken === undefined ? {} : { bearerToken }),
        store: artifactStore,
        outlineDocument: (documentId) => outlineEventStore.document(documentId),
        subscriptions: agentEventSubscriptionStore,
        readRun: (runId) => runtime.store.readRun(runId),
        readTask: (anchor) => runtime.store.readTask(anchor),
        getSessionDoc: sessionForResume,
        now: () => new Date(),
      },
    });
    if (artifactsResult.matched && artifactsResult.response !== undefined)
      return withNoStore(artifactsResult.response);
  }
  if (pathname.startsWith(`${PREFIX}/events/`)) {
    const eventsResult = await agentEventsHandler.handle(request, {
      prefix: PREFIX,
      context: {
        ...(principal === undefined ? {} : { principal }),
        // A run subscribing its Work presents its run token (#3570).
        ...(bearerToken === undefined ? {} : { bearerToken }),
        githubRepositories: controlPlaneRepositories(),
        hookSources: hookSourceRegistry,
        ...(process.env.AGENT_LCARS_OUTLINE_WEBHOOK_SECRET
          ? {
              outline: {
                store: outlineEventStore,
                artifacts: artifactStore,
                publish: publishOutlineSourceJob,
                drain: async () => {
                  await runtime.drain();
                },
                routing: {
                  store: agentEventSubscriptionStore,
                  publisher: defaultAgentEventPublisher,
                  resumeWork: queueWorkEventResume(runtime.orchestrator),
                },
              },
            }
          : {}),
        readRun: (runId) => runtime.store.readRun(runId),
        store: agentEventSubscriptionStore,
        attention: sessionAttentionStore,
        messages: sessionMessageStore,
        getSessionDoc: sessionForResume,
        readSessionDoc,
        now: () => new Date(),
        routeGithubEvent: async (event, host, createdCommentId) =>
          routeAgentEventToSubscriptions(
            event,
            (await agentEventSubscriptionStore.listForKey(event.key)).filter(
              (subscription) =>
                subscription.target.type === 'session' &&
                subscription.target.host === host,
            ),
            {
              store: agentEventSubscriptionStore,
              publisher: defaultAgentEventPublisher,
              resumeWork: async () => {
                throw new Error('Host GitHub source cannot resume Work');
              },
            },
            { createdCommentId, snapshot: true },
          ),
        routeEvent: async (event, origin) => {
          const routed = await routeAgentEvent(
            event,
            {
              store: agentEventSubscriptionStore,
              publisher: defaultAgentEventPublisher,
              resumeWork: queueWorkEventResume(runtime.orchestrator),
            },
            origin,
          );
          // An idle Work resumes now rather than at the next maintenance
          // drain.
          if (
            routed.deliveries.some(
              (delivery) => delivery.outcome === 'resume-queued',
            )
          )
            await runtime.drain();
          return routed;
        },
      },
    });
    if (eventsResult.matched && eventsResult.response !== undefined)
      return withNoStore(eventsResult.response);
  }
  const controlledRun = /^\/api\/work\/v1\/runs\/([^/]+)\/control$/u.exec(
    pathname,
  )?.[1];
  if (controlledRun !== undefined && request.method === 'GET')
    return runControlStream(request, {
      encodedRunId: controlledRun,
      bearerToken,
      store: runtime.store,
      watchRun: runtime.watchRun,
      now: () => new Date(),
    });
  const deferScheduledDreams =
    request.headers.get('x-lcars-defer-scheduled-dreams') === 'true';
  const workContext = {
    deferScheduledDreams,
    awaitingForm,
    ...(principal === undefined ? {} : { principal }),
    runtime,
    sessionsFor: sessionsForRuns,
    getSessionDoc: sessionForResume,
    sessionDocsForRuns,
    // Repository-scoped: the anchor-owner query must see every recent
    // session for the anchor's repository.
    ...anchorSessionReads,
    scheduleStore: createScheduleStore(),
    grants: workGrants,
    now: () => new Date(),
  };
  const runsResult = await runsHandler.handle(request, {
    prefix: PREFIX,
    context: {
      deferScheduledDreams,
      draftHandoffV1: request.headers.get('x-lcars-draft-handoff') === 'v1',
      reviewerCheckoutV2:
        request.headers.get('x-lcars-reviewer-checkout') === 'v2',
      ...(bearerToken === undefined ? {} : { bearerToken }),
      ...(principal === undefined ? {} : { principal }),
      store: runtime.store,
      orchestrator: runtime.orchestrator,
      ...(runtime.loadIssueLifecycle === undefined
        ? {}
        : {
            loadIssueLifecycle: runtime.loadIssueLifecycle,
          }),
      ...(runtime.reconcilePullRequestRemediation === undefined
        ? {}
        : {
            reconcilePullRequestRemediation:
              runtime.reconcilePullRequestRemediation,
          }),
      afterResponse: after,
      // #1799: `complete` (the only run-token route that mutates the
      // outbox) drains it after a settled report, same as every other
      // mutating route -- reached through the same `runtime` this handler
      // already builds for the items/schedules branch below, not a
      // second one.
      drain: runtime.drain,
      // Same clock the orchestrator's own `utcClock` (`orchestrator-
      // runtime.ts`) stamps `leaseExpiresAt` with, so `requireRunToken`'s
      // lease-expiry check is never independently skewed from it.
      now: () => new Date(),
      // Lazy: this context is built on every /api/work/v1/* request, most
      // of which (/items, /schedules) never reach a run-token route and so
      // never call `tokenFor`. Constructing `createDispatchTokenProvider`
      // eagerly here would fail-fast on missing `AGENT_LCARS_APP_*`
      // credentials for those requests too -- see
      // `lazyDispatchTokenProvider`'s own comment.
      tokens: lazyDispatchTokenProvider(() =>
        createDispatchTokenProvider(
          process.env,
          ORCHESTRATOR_GITHUB_PERMISSIONS,
        ),
      ),
      checkoutTokens: lazyDispatchTokenProvider(() =>
        createDispatchTokenProvider(process.env, DIRECT_RUNNER_PERMISSIONS),
      ),
      readOnlyCheckoutTokens: lazyDispatchTokenProvider(() =>
        createDispatchTokenProvider(process.env, READ_ONLY_RUNNER_PERMISSIONS),
      ),
      reviewerTokens: lazyDispatchTokenProvider(() =>
        createReviewerTokenProvider(process.env),
      ),
      reviewerRunTokens: lazyDispatchTokenProvider(() =>
        createReviewerTokenProvider(process.env, REVIEWER_RUN_PERMISSIONS),
      ),
      reviewerThreadTokens: lazyDispatchTokenProvider(() =>
        createReviewerTokenProvider(process.env, REVIEWER_THREAD_PERMISSIONS),
      ),
      codexAuth: codexAuthStore('agent-lcars-codex-auth'),
    },
  });
  if (runsResult.matched && runsResult.response !== undefined) {
    const completed = /^\/api\/work\/v1\/runs\/([^/]+)\/complete$/u.exec(
      pathname,
    )?.[1];
    if (completed !== undefined && runsResult.response.ok)
      after(() =>
        resumeEarlyAnswer(workContext, decodeURIComponent(completed)),
      );
    return withNoStore(runsResult.response);
  }

  if (/^\/api\/work\/v1\/(?:inbox|views)(?:\/|$)/u.test(pathname)) {
    const viewer = consoleViewer(principal, session);
    const file =
      /^\/api\/work\/v1\/views\/sessions\/([^/]+)\/files\/(.+)$/u.exec(
        pathname,
      );
    if (file?.[1] && file[2] && request.method === 'GET')
      return withNoStore(
        await sessionFileResponse({
          admin: viewer !== undefined,
          authenticated: principal !== undefined,
          id: file[1],
          name: file[2],
          range: request.headers.get('range'),
        }),
      );
    const result = await consoleHandler.handle(request, {
      prefix: PREFIX,
      context: {
        ...(viewer && { viewer }),
        work: workContext,
        snoozes: getDecisionSnoozeStore,
      },
    });
    return withNoStore(result.response ?? new Response(null, { status: 404 }));
  }
  if (pathname === PREFIX + '/interactions') {
    const canReadAll = consoleViewer(principal, session) !== undefined;
    const result = await interactionsHandler.handle(request, {
      prefix: PREFIX,
      context: {
        ...workContext,
        ...(bearerToken ? { bearerToken } : {}),
        ...(canReadAll ? { canReadAll: true } : {}),
      },
    });
    return withNoStore(result.response ?? new Response(null, { status: 404 }));
  }
  const { matched, response } = await handler.handle(request, {
    prefix: PREFIX,
    context: workContext,
  });
  if (
    pathname === PREFIX + '/maintenance/tick' &&
    response?.ok &&
    principal?.scopes.has('work.cron')
  )
    after(() => reconcileInteractions(workContext));
  return withNoStore(
    matched && response !== undefined
      ? response
      : Response.json({ error: 'Not found' }, { status: 404 }),
  );
}

/** Every response this route answers with is per-caller, credential-gated
 *  data (an item's live state, a run-token secret, a 401) -- never safe for
 *  a shared HTTP cache to reuse across callers. Matches every `api/control-
 *  plane/*` route's own `Cache-Control: no-store` header. Wrapping the
 *  final `Response` here (both the runs-router and items/schedules
 *  branches) is simpler than threading a header through oRPC's own
 *  `OpenAPIHandler`, which has no hook for adding one to every response it
 *  produces. */
function withNoStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export const GET = handle;
export const PUT = handle;
export const POST = handle;
export const DELETE = handle;
export const PATCH = handle;
