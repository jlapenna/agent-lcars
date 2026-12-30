import 'server-only';

import { createHash } from 'node:crypto';

import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import {
  isLive,
  isWorkAnchor,
  type Run,
  runRecoveryDeadline,
} from '@agent-lcars/orchestrator';
import { type SessionDoc } from '@agent-lcars/telemetry';
import {
  type AgentEvent,
  agentEventsContract,
  type AgentEventSubscription,
  type AgentEventSubscriptionView,
  type AgentEventTarget,
  GITHUB_STREAM_KINDS,
  isCommentSource,
  isPendingSubscriptionExpired,
  MAX_AGENT_EVENT_CLOCK_SKEW_MS,
  parseAgentEventKey,
  parseAgentEventSelector,
  parseSubscriptionAddress,
  PENDING_OUTLINE_SUBSCRIPTION_TTL_MS,
  validateSubscriptionRequest,
} from '@agent-lcars/work';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import {
  type AgentEventSubscriptionStore,
  CommentReceiptConflict,
  type Registration,
} from './agent-event-store';
import {
  hookAudienceAllows,
  HookRegistryUnavailableError,
  type HookSource,
  type HookSourceRegistry,
} from './hook-event-source';
import {
  acceptOutlineSourceReport,
  OUTLINE_SOURCE_HOST,
  type OutlineSourceDependencies,
  queueOutlineFallback,
} from './outline-event-source';
import { runTokenMatches } from './run-token';
import type { SessionAttentionStore } from './session-attention-store';
import type { SessionMessageStore } from './session-message-store';
import type { WorkPrincipal } from './work-auth';

export interface AgentEventsContext {
  outline?: OutlineSourceDependencies;
  /** The registered webhook sources (#3849); absent means none. */
  hookSources?: HookSourceRegistry;
  /** Repositories whose App webhooks this console consumes. */
  githubRepositories: readonly string[];
  principal?: WorkPrincipal;
  /** The raw `Authorization: Bearer` value, checked as a run token only
   * when it did not verify as a principal. */
  bearerToken?: string;
  /** One run document, for a run-token caller (#3570). */
  readRun: (runId: string) => Promise<Run | undefined>;
  store: AgentEventSubscriptionStore;
  /** Which sessions wait on their operator, as their hosts report it. */
  attention: SessionAttentionStore;
  /** Messages admins sent to workstation sessions. */
  messages: SessionMessageStore;
  /** One telemetry session document, or `undefined` when it cannot be read. */
  getSessionDoc: (sessionId: string) => Promise<SessionDoc | undefined>;
  /** One telemetry session document, or `undefined` when there is none.
   * Throws when telemetry cannot be read, so the caller's request fails as
   * retryable instead of reading as "no such session". */
  readSessionDoc: (sessionId: string) => Promise<SessionDoc | undefined>;
  now: () => Date;
  /** Routes one event to its subscriptions (`routeAgentEvent`). */
  routeEvent: (
    event: AgentEvent,
    origin: AgentEventTarget,
  ) => Promise<{ eventId: string; deliveries: readonly { outcome: string }[] }>;
  routeGithubEvent: (
    event: AgentEvent,
    host: string,
    createdCommentId?: string,
  ) => Promise<{ eventId: string; deliveries: readonly { outcome: string }[] }>;
}

/** At most this many subscriptions per session; a runaway loop in one
 * session cannot fill the collection. */
export const MAX_SUBSCRIPTIONS_PER_SESSION = 64;

/** At most this many subscriptions per native Work, made by its runs. */
export const MAX_SUBSCRIPTIONS_PER_WORK = 16;

/** Pipelines whose runs an event can resume: the agent CLIs the direct
 * runner starts in `event` mode. Recipes and claw agents run their own
 * modes and cannot be resumed this way. */
const EVENT_RESUMABLE_PIPELINES: ReadonlySet<string> = new Set(
  DISPATCH_PIPELINES,
);
const EVENT_RESUMABLE_MODES: ReadonlySet<string> = new Set([
  'implement',
  'reply',
  'event',
]);

/** The host a delivery agent's verified service-account email names:
 * `agent-events-<host>@<project>.iam.gserviceaccount.com`. The account ids
 * come from `infra/terraform/agent_events.tf`. */
const DELIVERY_SUBJECT =
  /^agent-events-([a-z][a-z0-9-]{0,16})@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/u;

export function deliveryHost(
  principal: Pick<WorkPrincipal, 'subject' | 'via'>,
): string | undefined {
  if (principal.via !== 'google') return undefined;
  return DELIVERY_SUBJECT.exec(principal.subject.toLowerCase())?.[1];
}

/** Whether the session telemetry says this session is running on `host`:
 * an interactive CLI session, reported by that host, with no recorded end.
 * How long it has been quiet does not matter: a session at its prompt reports
 * nothing, and the host refuses what it cannot deliver. */
export function sessionLiveOnHost(
  doc: SessionDoc | undefined,
  host: string,
): boolean {
  return (
    sessionReportedByHost(doc, host) &&
    doc?.liveness !== 'ended' &&
    doc?.liveness !== 'stale'
  );
}

/** Whether the session telemetry names `host` as the session's own, live
 * or not: an `ended` report arrives after the session stopped. */
export function sessionReportedByHost(
  doc: SessionDoc | undefined,
  host: string,
): boolean {
  return doc?.source === 'cli' && doc.host?.toLowerCase() === host;
}

/** A host's clock may run a little ahead; a report from further ahead is
 * malformed. */
export const MAX_REPORT_CLOCK_SKEW_MS = MAX_AGENT_EVENT_CLOCK_SKEW_MS;

/** One id per session, kind and moment, so a report the host repeats after
 * a lost answer routes as a duplicate. */
export function sessionEventId(
  sessionId: string,
  kind: string,
  occurredAt: string,
): string {
  return `session.${sessionId}.${kind}.${occurredAt}`;
}

/** The same session, key, kinds, until and excluded actors always get the
 * same id, so a retried subscribe returns what the first one created. A
 * subscription without excluded actors keeps the id it had before they
 * existed. */
export function agentEventSubscriptionId(
  subscription: Pick<
    AgentEventSubscription,
    | 'key'
    | 'kinds'
    | 'until'
    | 'target'
    | 'excludeActors'
    | 'excludeSelf'
    | 'deliver'
  >,
): string {
  const kinds = subscription.kinds ? [...subscription.kinds].sort() : null;
  const excluded = subscription.excludeActors
    ? [[...subscription.excludeActors].sort()]
    : [];
  return createHash('sha256')
    .update(
      JSON.stringify([
        subscription.target,
        subscription.key,
        kinds,
        subscription.until ?? null,
        ...excluded,
        ...(subscription.excludeSelf ? ['exclude-self'] : []),
        ...(subscription.deliver === 'idle' ? ['idle'] : []),
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

function view(
  subscription: AgentEventSubscription,
  context: AgentEventsContext,
): AgentEventSubscriptionView {
  const native =
    subscription.target.type === 'session' &&
    subscription.source === 'github:pr' &&
    !isAppRepository(subscription.key, subscription.source, context);
  const kinds =
    subscription.kinds ?? (native ? GITHUB_STREAM_KINDS : undefined);
  return {
    ...(native ? { githubStream: true } : {}),
    id: subscription.id,
    key: subscription.key,
    source: subscription.source,
    ...(kinds === undefined ? {} : { kinds: [...kinds] }),
    ...(subscription.until === undefined ? {} : { until: subscription.until }),
    ...(subscription.excludeSelf && { excludeSelf: true }),
    ...(subscription.deliver && { deliver: subscription.deliver }),
    ...(subscription.excludeActors === undefined
      ? {}
      : { excludeActors: [...subscription.excludeActors] }),
    ...(subscription.status === 'pending'
      ? {
          status: 'pending' as const,
          ...(subscription.pendingExpiresAt === undefined
            ? {}
            : { pendingExpiresAt: subscription.pendingExpiresAt }),
        }
      : {}),
    target: subscription.target,
    createdAt: subscription.createdAt,
  };
}

const os = implement(agentEventsContract).$context<AgentEventsContext>();

/** Who is calling: a host's delivery identity, or a dispatched run whose
 * token is checked against the run named in the request. */
type Caller =
  | { readonly kind: 'host'; readonly host: string }
  | { readonly kind: 'run'; readonly token: string };

/** Every procedure is built from `authenticated`: the caller holds
 * `events.deliver` as a host's delivery identity, or presents a bearer that
 * verified as no principal at all, which each handler then checks as the
 * token of the run its input names. It runs before input validation, like
 * the Work API's other scope gates. */
const authenticated = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (principal === undefined && context.bearerToken !== undefined)
    return next({
      context: {
        caller: { kind: 'run', token: context.bearerToken } as Caller,
      },
    });
  if (!principal?.scopes.has('events.deliver'))
    throw new ORPCError('UNAUTHORIZED', {
      message: 'events.deliver scope or a run token required',
    });
  const host = deliveryHost(principal);
  // A grant carrying the scope for any other subject is a configuration
  // error; it confers nothing.
  if (host === undefined)
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Only a host delivery identity may manage event subscriptions',
    });
  return next({ context: { caller: { kind: 'host', host } as Caller } });
});

/** The run a run-token caller acts as: its token must match the run's
 * claim, and the run must still be live within its lease -- the same checks
 * every run-token route makes. One answer for each failure. */
async function runCaller(
  context: AgentEventsContext & { caller: Caller },
  runId: string | undefined,
): Promise<Run> {
  if (context.caller.kind !== 'run')
    throw new ORPCError('BAD_REQUEST', {
      message: 'runId is only for a dispatched run calling with its run token',
    });
  // A bearer that verified as no principal and names no run is judged as
  // an unauthenticated caller, so a host whose ID token failed verification
  // reads 401, not a request-shape error.
  if (runId === undefined)
    throw new ORPCError('UNAUTHORIZED', {
      message: 'events.deliver scope, or a run token with its runId, required',
    });
  const run = await context.readRun(runId);
  if (
    run?.queue?.tokenHash === undefined ||
    !runTokenMatches(context.caller.token, run.queue.tokenHash) ||
    !isLive(run.state) ||
    Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) <=
      context.now().getTime()
  )
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Invalid or expired run token',
    });
  return run;
}

function requireHost(caller: Caller): string {
  if (caller.kind !== 'host')
    throw new ORPCError('UNAUTHORIZED', {
      message: 'events.deliver scope required',
    });
  return caller.host;
}

/** A run's own native Work, if an event can resume it. */
export function resumableWorkId(run: Run): string | undefined {
  if (!isWorkAnchor(run.task)) return undefined;
  if (!EVENT_RESUMABLE_PIPELINES.has(run.pipeline)) return undefined;
  if (!EVENT_RESUMABLE_MODES.has(run.params?.['mode'] ?? '')) return undefined;
  return run.task.workId;
}

/** The Work a run caller's subscriptions belong to; any run of the Work
 * may see and remove them. */
function ownWorkId(run: Run): string | undefined {
  return isWorkAnchor(run.task) ? run.task.workId : undefined;
}

/** A registration is a wakeup contract, not just a syntactically valid key.
 * Reject sources without a deployed producer so callers can use their fallback.
 * Keep this at the source owner; clients must not copy the fleet inventory. */
function isAppRepository(
  key: string,
  source: string,
  context: AgentEventsContext,
): boolean {
  const repository = key
    .slice(source.length + 1)
    .split(/[/#]/u)
    .slice(0, 2)
    .join('/');
  return context.githubRepositories.some(
    (repo) => repo.toLowerCase() === repository,
  );
}

async function requireAvailableSource(
  value: Extract<
    ReturnType<typeof validateSubscriptionRequest>,
    { ok: true }
  >['value'],
  context: AgentEventsContext,
  target: { type: 'session'; host: string } | { type: 'work' },
  githubStream = false,
): Promise<'active' | 'pending'> {
  if (value.source === 'lcars:session') {
    const doc = await context.getSessionDoc(
      value.key.slice('lcars:session:'.length),
    );
    // Only a host's events agent reports session events, and only for CLI
    // sessions, so a watch on a run's session would never fire.
    if (doc !== undefined && doc.source !== 'cli')
      throw new ORPCError('FORBIDDEN', {
        message:
          'LCARS reports no events for the session of a run; watch its pull request, issue or Actions run instead',
      });
  }
  if (value.source === 'outline:doc') {
    if (!context.outline)
      throw new ORPCError('FORBIDDEN', {
        message: 'Outline event delivery is not configured',
      });
    const documentId = value.key.slice('outline:doc:'.length);
    const observed = await context.outline.store.document(documentId);
    if (!observed?.agentCreated && observed?.creatorVerified !== true) {
      await context.outline.publish({ type: 'outline-observe', documentId });
      return 'pending';
    }
    if (!observed?.agentCreated)
      throw new ORPCError('FORBIDDEN', {
        message: 'Only agent-created Outline documents may be subscribed',
      });
  }
  if (value.source === 'hook') {
    const name = value.key.split(':')[1];
    let registered: HookSource | undefined;
    try {
      registered = await context.hookSources?.get(name);
    } catch (error) {
      if (!(error instanceof HookRegistryUnavailableError)) throw error;
      throw new ORPCError('SERVICE_UNAVAILABLE', {
        message: 'Hook sources cannot be read right now; try again',
      });
    }
    // One answer for a source that does not exist and one this subscriber
    // may not watch, before anything about the registration is used.
    if (registered === undefined || !hookAudienceAllows(registered, target))
      throw new ORPCError('FORBIDDEN', {
        message: `Hook source ${name} is not available to this subscriber (OPERATIONS.md, "Hook event sources")`,
      });
    const unknown = [...(value.kinds ?? []), value.until ?? '']
      .filter((kind) => kind !== '')
      .find((kind) => !registered.kinds.includes(kind));
    if (unknown !== undefined)
      throw new ORPCError('BAD_REQUEST', {
        message: `Hook source ${name} has no kind ${unknown}; its kinds are ${registered.kinds.join(', ')}`,
      });
  }
  if (value.source.startsWith('github:')) {
    const repository = value.key
      .slice(value.source.length + 1)
      .split(/[/#]/u)
      .slice(0, 2)
      .join('/');
    if (!isAppRepository(value.key, value.source, context)) {
      if (githubStream && value.source === 'github:pr') {
        const supported: readonly string[] = GITHUB_STREAM_KINDS;
        const requested = value.kinds ?? supported;
        const kindOf = (selector: string) =>
          parseAgentEventSelector(selector).kind;
        if (
          requested.every((selector) => supported.includes(kindOf(selector))) &&
          (!value.until || supported.includes(kindOf(value.until)))
        )
          return 'active';
        throw new ORPCError('FORBIDDEN', {
          message: `GitHub preview streams support only ${supported.join(', ')}`,
        });
      }
      throw new ORPCError('FORBIDDEN', {
        message: `GitHub event delivery is not available for ${repository}: the App source does not watch this repository`,
      });
    }
  }
  return 'active';
}

export const agentEventsRouter = os.router({
  reportOutline: authenticated.reportOutline.handler(
    async ({ input, context }) => {
      if (
        requireHost(context.caller) !== OUTLINE_SOURCE_HOST ||
        !context.outline
      )
        throw new ORPCError('FORBIDDEN', {
          message:
            'Only the configured Outline source may report authorization',
        });
      return acceptOutlineSourceReport(input, context.outline);
    },
  ),
  observeOutline: authenticated.observeOutline.handler(
    async ({ input, context }) => {
      if (
        requireHost(context.caller) !== OUTLINE_SOURCE_HOST ||
        !context.outline
      )
        throw new ORPCError('FORBIDDEN', {
          message:
            'Only the configured Outline source may attest document creators',
        });
      await context.outline.store.observe(input.documentId, input.agentCreated);
      if (input.agentCreated) {
        await context.store.activatePendingOutline(
          input.documentId,
          context.now().getTime(),
        );
      } else {
        await context.store.revokePendingOutline(input.documentId);
      }
      return { ok: true as const };
    },
  ),
  fallbackOutline: authenticated.fallbackOutline.handler(
    async ({ input, context }) => {
      const host = requireHost(context.caller);
      if (!context.outline)
        throw new ORPCError('SERVICE_UNAVAILABLE', {
          message: 'Outline fallback is not active',
        });
      if (
        !(await queueOutlineFallback(
          input.deliveryId,
          host,
          context.outline.store,
          context.outline.publish,
        ))
      )
        throw new ORPCError('FORBIDDEN', {
          message: 'No Outline delivery receipt for this host',
        });
      return { ok: true as const };
    },
  ),
  commentReceipt: authenticated.commentReceipt.handler(
    async ({ input, context, errors }) => {
      let target: AgentEventTarget;
      const now = context.now();
      if (context.caller.kind === 'run') {
        const run = await runCaller(context, input.runId);
        const workId = resumableWorkId(run);
        if (!workId || input.sessionId !== undefined) throw errors.FORBIDDEN();
        target = { type: 'work', workId };
      } else {
        const host = requireHost(context.caller);
        if (
          input.runId !== undefined ||
          !input.sessionId ||
          !sessionLiveOnHost(await context.getSessionDoc(input.sessionId), host)
        )
          throw errors.FORBIDDEN();
        target = { type: 'session', host, sessionId: input.sessionId };
      }
      const key = parseAgentEventKey(input.key);
      if (
        !key.ok ||
        key.value.key !== input.key ||
        !isCommentSource(key.value.source) ||
        (input.commentId !== undefined &&
          (key.value.source === 'outline:doc') !==
            input.commentId.includes('-')) ||
        (key.value.source === 'outline:doc' &&
          input.commentId !== undefined &&
          input.commentId !== input.operation)
      )
        throw errors.BAD_REQUEST();
      try {
        const recorded = await context.store.recordComment(
          target,
          input,
          now.getTime(),
        );
        return { recorded };
      } catch (error) {
        if (error instanceof CommentReceiptConflict)
          throw errors.CONFLICT({ message: error.message });
        throw error;
      }
    },
  ),
  subscribe: authenticated.subscribe.handler(
    async ({ input, context, errors }) => {
      const run =
        context.caller.kind === 'run'
          ? await runCaller(context, input.runId)
          : undefined;
      const address = parseSubscriptionAddress(input);
      if (!address.ok) throw errors.BAD_REQUEST({ message: address.error });
      const request = address.value;
      let validated = validateSubscriptionRequest(request);
      // A preview stream covers fewer kinds, so a preset keeps only those,
      // but only when one will actually serve this subscription: an offer
      // from the host does not clip an App-backed PR or another source.
      if (
        input.githubStream &&
        validated.ok &&
        validated.value.source === 'github:pr' &&
        !isAppRepository(validated.value.key, validated.value.source, context)
      )
        validated = validateSubscriptionRequest(request, {
          supportedKinds: GITHUB_STREAM_KINDS,
        });
      const now = context.now();
      if (run !== undefined) {
        if (request.deliver !== undefined)
          throw errors.BAD_REQUEST({
            message: 'Delivery mode applies only to terminal sessions',
          });
        if (input.githubStream)
          throw errors.BAD_REQUEST({
            message: 'Native Work cannot use a host GitHub stream',
          });
        if (input.sessionId !== undefined)
          throw errors.BAD_REQUEST({
            message: 'A run subscribes its Work, not a session',
          });
        const workId = resumableWorkId(run);
        if (workId === undefined)
          throw errors.FORBIDDEN({
            message: isWorkAnchor(run.task)
              ? 'This run’s Work cannot be resumed by an event: only agent runs (claude, codex, opencode, agy, pi) of coding Work can'
              : 'Only a run of native Work can subscribe; LCARS already resumes issue and pull-request work on reviews and CI',
          });
        if (input.workId !== undefined && input.workId !== workId)
          throw errors.FORBIDDEN({
            message: 'A run may subscribe only its own Work',
          });
        if (!validated.ok)
          throw errors.BAD_REQUEST({ message: validated.error });
        if (validated.value.key === `lcars:work:${workId}`)
          throw errors.BAD_REQUEST({
            message: 'A Work cannot subscribe to its own state',
          });
        const availability = await requireAvailableSource(
          validated.value,
          context,
          {
            type: 'work',
          },
        );
        return createOrReuseSubscription({
          context,
          validated: validated.value,
          availability,
          target: { type: 'work', workId },
          now,
          countExisting: async () =>
            (await context.store.listForWork(workId)).length,
          maxCount: MAX_SUBSCRIPTIONS_PER_WORK,
          capMessage: `Work ${workId} already has ${MAX_SUBSCRIPTIONS_PER_WORK} subscriptions`,
          errors,
        });
      }
      const host = requireHost(context.caller);
      if (input.runId !== undefined || input.workId !== undefined)
        throw errors.BAD_REQUEST({
          message:
            'Work targets are subscribed by a dispatched run with its run token; subscribe a session with sessionId',
        });
      if (input.sessionId === undefined)
        throw errors.BAD_REQUEST({ message: 'sessionId is required' });
      const sessionId = input.sessionId;
      if (!validated.ok) throw errors.BAD_REQUEST({ message: validated.error });
      // One answer for a missing session, a session on another host, and an
      // ended one: a host learns nothing about sessions it does not run.
      if (!sessionLiveOnHost(await context.getSessionDoc(sessionId), host))
        throw errors.FORBIDDEN({
          message: `Session ${sessionId} is not a live session reported by ${host}`,
        });
      const availability = await requireAvailableSource(
        validated.value,
        context,
        { type: 'session', host },
        input.githubStream === true,
      );
      return createOrReuseSubscription({
        context,
        validated: validated.value,
        availability,
        target: { type: 'session', sessionId, host },
        now,
        countExisting: () => context.store.countForSession(sessionId),
        maxCount: MAX_SUBSCRIPTIONS_PER_SESSION,
        capMessage: `Session ${sessionId} already has ${MAX_SUBSCRIPTIONS_PER_SESSION} subscriptions`,
        errors,
      });
    },
  ),
  list: authenticated.list.handler(async ({ input, context }) => {
    let subscriptions: AgentEventSubscription[];
    if (context.caller.kind === 'run') {
      const workId = ownWorkId(await runCaller(context, input.runId));
      subscriptions =
        workId === undefined ? [] : await context.store.listForWork(workId);
    } else {
      if (input.runId !== undefined)
        throw new ORPCError('BAD_REQUEST', {
          message:
            'runId is only for a dispatched run calling with its run token',
        });
      subscriptions = await context.store.listForHost(
        context.caller.host,
        input.sessionId,
      );
    }
    const nowMs = context.now().getTime();
    return {
      subscriptions: subscriptions
        .filter(
          (subscription) => !isPendingSubscriptionExpired(subscription, nowMs),
        )
        .map((subscription) => view(subscription, context))
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    };
  }),
  reportGithub: authenticated.reportGithub.handler(
    async ({ input, context, errors }) => {
      const host = requireHost(context.caller);
      const event = input.event;
      const parsed = parseAgentEventKey(event.key);
      const supported: readonly string[] = GITHUB_STREAM_KINDS;
      if (
        !parsed.ok ||
        parsed.value.source !== 'github:pr' ||
        isAppRepository(event.key, 'github:pr', context) ||
        !supported.includes(event.kind)
      ) {
        throw errors.FORBIDDEN({
          message: 'Host GitHub events are only for non-App PR preview streams',
        });
      }
      if (
        Date.parse(event.occurredAt) - context.now().getTime() >
        MAX_REPORT_CLOCK_SKEW_MS
      )
        throw errors.BAD_REQUEST({ message: 'occurredAt is in the future' });
      const [repository, number] = parsed.value.id.split('#');
      // The link is always generated here, never supplied by an external payload.
      const routed = await context.routeGithubEvent(
        { ...event, link: `https://github.com/${repository}/pull/${number}` },
        host,
        event.kind === 'comment' ? input.createdCommentId : undefined,
      );
      return {
        eventId: routed.eventId,
        delivered: routed.deliveries.filter((d) => d.outcome === 'published')
          .length,
        ...(routed.deliveries.some((d) => d.outcome === 'receipt-pending') && {
          receiptPending: true as const,
        }),
      };
    },
  ),
  reportSession: authenticated.reportSession.handler(
    async ({ input, context, errors }) => {
      const host = requireHost(context.caller);
      const now = context.now();
      if (
        Date.parse(input.occurredAt) - now.getTime() >
        MAX_REPORT_CLOCK_SKEW_MS
      )
        throw errors.BAD_REQUEST({ message: 'occurredAt is in the future' });
      const doc = await context.getSessionDoc(input.sessionId);
      // An idle session must still be live here; an ended one has stopped,
      // so only the host the telemetry names for it is checked. One answer
      // for every refusal, as with subscribe.
      const accepted =
        input.kind === 'ended'
          ? sessionReportedByHost(doc, host)
          : sessionLiveOnHost(doc, host);
      if (!accepted)
        throw errors.FORBIDDEN({
          message: `Session ${input.sessionId} is not a ${input.kind === 'ended' ? '' : 'live '}session reported by ${host}`,
        });
      const event: AgentEvent = {
        id: sessionEventId(input.sessionId, input.kind, input.occurredAt),
        key: `lcars:session:${input.sessionId}`,
        kind: input.kind,
        occurredAt: input.occurredAt,
      };
      const routed = await context.routeEvent(event, {
        type: 'session',
        host,
        sessionId: input.sessionId,
      });
      return {
        eventId: routed.eventId,
        delivered: routed.deliveries.filter(
          (delivery) => delivery.outcome === 'published',
        ).length,
      };
    },
  ),
  reportSessionAttention: authenticated.reportSessionAttention.handler(
    async ({ input, context, errors }) => {
      const host = requireHost(context.caller);
      const now = context.now();
      if (
        Date.parse(input.occurredAt) - now.getTime() >
        MAX_REPORT_CLOCK_SKEW_MS
      )
        throw errors.BAD_REQUEST({ message: 'occurredAt is in the future' });
      // `none` needs no telemetry: the store clears only a wait this host
      // reported, and a session whose document expired must stay clearable.
      if (input.attention !== 'none') {
        // A failed read throws (a 5xx the host retries): refusing here
        // would have the host clear a wait that still stands.
        const doc = await context.readSessionDoc(input.sessionId);
        // One answer for every refusal, as with subscribe.
        if (!sessionLiveOnHost(doc, host))
          throw errors.FORBIDDEN({
            message: `Session ${input.sessionId} is not an unended session reported by ${host}`,
          });
      }
      return {
        recorded: await context.attention.report({
          sessionId: input.sessionId,
          host,
          attention: input.attention,
          occurredAt: input.occurredAt,
          ...(input.attention !== 'none' &&
            input.terminal !== undefined && { terminal: input.terminal }),
          now,
        }),
      };
    },
  ),
  reportSessionMessage: authenticated.reportSessionMessage.handler(
    async ({ input, context, errors }) => {
      const host = requireHost(context.caller);
      const now = context.now();
      if (
        Date.parse(input.occurredAt) - now.getTime() >
        MAX_REPORT_CLOCK_SKEW_MS
      )
        throw errors.BAD_REQUEST({ message: 'occurredAt is in the future' });
      const settled = await context.messages.settle({
        sessionId: input.sessionId,
        messageId: input.messageId,
        host,
        outcome: input.outcome,
        ...(input.reason && { reason: input.reason }),
        now,
      });
      // One answer for a message that does not exist and one addressed to
      // another host.
      if (settled === 'missing')
        throw errors.FORBIDDEN({
          message: `No message ${input.messageId} for ${host}`,
        });
      return { recorded: settled === 'recorded' };
    },
  ),
  unsubscribe: authenticated.unsubscribe.handler(
    async ({ input, context, errors }) => {
      const existing = await context.store.get(input.id);
      if (context.caller.kind === 'run') {
        const workId = ownWorkId(await runCaller(context, input.runId));
        // Another Work's subscription reads as absent.
        if (
          workId === undefined ||
          existing?.target.type !== 'work' ||
          existing.target.workId !== workId
        )
          throw errors.NOT_FOUND();
      } else {
        if (input.runId !== undefined) throw errors.NOT_FOUND();
        if (!existing) {
          const createdAt = await context.store.deletedRegistration(
            context.caller.host,
            input.id,
            context.now().getTime(),
          );
          if (
            createdAt &&
            (input.expectedCreatedAt === undefined ||
              input.expectedCreatedAt === createdAt)
          )
            return { id: input.id, deleted: true as const, createdAt };
          throw errors.NOT_FOUND();
        }
        // Another host's subscription reads as absent.
        if (
          existing?.target.type !== 'session' ||
          existing.target.host !== context.caller.host
        )
          throw errors.NOT_FOUND();
      }
      if (
        (input.expectedCreatedAt !== undefined &&
          input.expectedCreatedAt !== existing.createdAt) ||
        !(await context.store.delete(
          input.id,
          existing.createdAt,
          context.now().getTime(),
        ))
      )
        throw errors.CONFLICT();
      return {
        id: input.id,
        deleted: true as const,
        ...(existing.scopedDelivery && {
          createdAt: existing.createdAt,
        }),
      };
    },
  ),
});

async function createOrReuseSubscription(args: {
  context: AgentEventsContext;
  validated: Extract<
    ReturnType<typeof validateSubscriptionRequest>,
    { ok: true }
  >['value'];
  availability: Awaited<ReturnType<typeof requireAvailableSource>>;
  target: AgentEventTarget;
  now: Date;
  countExisting: () => Promise<number>;
  maxCount: number;
  capMessage: string;
  errors: { CONFLICT: (opts: { message: string }) => unknown };
}) {
  const { context, validated, availability, target, now } = args;
  const subscription: Registration = {
    ...validated,
    ...(target.type === 'session' && { scopedDelivery: true }),
    id: agentEventSubscriptionId({ ...validated, target }),
    ...(availability === 'pending'
      ? {
          status: 'pending' as const,
          pendingExpiresAt: new Date(
            now.getTime() + PENDING_OUTLINE_SUBSCRIPTION_TTL_MS,
          ).toISOString(),
        }
      : {}),
    target,
    createdAt: now.toISOString(),
  };
  const existing = await context.store.get(subscription.id);
  if (existing !== undefined) {
    if (isPendingSubscriptionExpired(existing, now.getTime())) {
      await context.store.delete(existing.id, existing.createdAt);
    } else {
      return view(existing, context);
    }
  }
  if ((await args.countExisting()) >= args.maxCount)
    throw args.errors.CONFLICT({ message: args.capMessage });
  return view((await context.store.create(subscription)).subscription, context);
}

/** Served under the Work API's prefix beside the items and runs handlers. */
export function createAgentEventsHandler(): OpenAPIHandler<AgentEventsContext> {
  return new OpenAPIHandler(agentEventsRouter);
}
