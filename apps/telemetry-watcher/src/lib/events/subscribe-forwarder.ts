import {
  agentEventsContract,
  type AgentEventSubscriptionRequest,
  type AgentEventSubscriptionView,
  type ArtifactRecord,
  artifactsContract,
  type ArtifactSummary,
  type ArtifactUpsertInput,
  type CommentReceipt,
  type OutlineSourceReport,
  type SessionAttention,
  type SessionMessageReport,
} from '@agent-lcars/work';
import {
  COMMON_ERROR_STATUSES,
  createORPCClient,
  MalformedResponseError,
  ORPCError,
} from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi/fetch';
import { GoogleAuth } from 'google-auth-library';

import type { GithubPreviewEvent } from './github-stream-source';
import type { LocalErrorCode } from './local-protocol';

/**
 * Forwards a session's subscribe, list and unsubscribe requests to the
 * console's Work API (`/api/work/v1/events/subscriptions`), authenticated
 * with a Google ID token minted from this host's agent-events service
 * account. The console takes the host from that verified identity, so no
 * request carries one.
 */
export type ForwardResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: Exclude<LocalErrorCode, 'not-configured'>;
      readonly message: string;
      /** Whether the same request may succeed later. */
      readonly retryable: boolean;
    };

export interface SubscriptionForwarder {
  commentReceipt?(
    sessionId: string,
    input: CommentReceipt,
  ): Promise<ForwardResult<{ recorded: boolean }>>;
  subscribe(
    sessionId: string,
    request: AgentEventSubscriptionRequest,
    githubStream?: boolean,
  ): Promise<ForwardResult<AgentEventSubscriptionView>>;
  list(
    sessionId: string | undefined,
  ): Promise<ForwardResult<readonly AgentEventSubscriptionView[]>>;
  unsubscribe(
    id: string,
    expectedCreatedAt?: string,
  ): Promise<
    ForwardResult<{ readonly id: string; readonly createdAt?: string }>
  >;
  reportGithub(
    event: GithubPreviewEvent,
  ): Promise<ForwardResult<SessionReportResult>>;
  reportOutline(
    report: OutlineSourceReport,
  ): Promise<ForwardResult<SessionReportResult>>;
  observeOutline(
    documentId: string,
    agentCreated: boolean,
  ): Promise<ForwardResult<{ ok: true }>>;
  fallbackOutline(deliveryId: string): Promise<ForwardResult<{ ok: true }>>;
  /** Reports that a session on this host went idle or ended. */
  reportSession(
    sessionId: string,
    kind: SessionReportKind,
    occurredAt: string,
  ): Promise<ForwardResult<SessionReportResult>>;
  /** Reports whether a session on this host waits on its operator. */
  reportSessionAttention?(
    sessionId: string,
    attention: SessionAttention,
    occurredAt: string,
    /** The herdr-core terminal the session was found in. */
    terminal?: string,
  ): Promise<ForwardResult<{ readonly recorded: boolean }>>;
  /** Reports what became of a message an admin sent to a session here. */
  reportSessionMessage?(
    report: SessionMessageReport,
  ): Promise<ForwardResult<{ readonly recorded: boolean }>>;
  artifactUpsert?(
    sessionId: string,
    artifact: ArtifactUpsertInput,
  ): Promise<ForwardResult<ArtifactSummary>>;
  artifactList?(
    sessionId: string,
    limit?: number,
  ): Promise<ForwardResult<readonly ArtifactSummary[]>>;
  artifactGet?(
    sessionId: string,
    id: string,
    uri?: string,
  ): Promise<ForwardResult<ArtifactRecord | null>>;
}

export type SessionReportKind = 'idle' | 'ended';
export interface SessionReportResult {
  readonly eventId: string;
  /** Subscriptions the event was published to. */
  readonly delivered: number;
  /** A subscriber's own comment write is unconfirmed: report again. */
  readonly receiptPending?: true;
}

export interface WorkApiForwarderDeps {
  /** The console origin, such as `https://lcars.jlapenna.net`. */
  readonly origin: string;
  readonly fetch: typeof fetch;
  /** A Google ID token for the Work API audience. */
  readonly idToken: () => Promise<string>;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 300;

type AgentEventsClient = RouterContractClient<typeof agentEventsContract>;
type ArtifactsClient = RouterContractClient<typeof artifactsContract>;

/** The console's own message, bounded and on one line. */
function serverMessage(error: ORPCError<string, unknown>): string | undefined {
  const message = error.message.replace(/\s+/gu, ' ').trim();
  return message ? message.slice(0, MAX_MESSAGE_CHARS) : undefined;
}

/** The HTTP status behind an error: oRPC carries the code its status maps
 * to, and a response that was not an oRPC error (the Work API route's own
 * 403, a proxy's 502) keeps the response it came from. */
export function errorStatus(error: ORPCError<string, unknown>): number {
  const common = (COMMON_ERROR_STATUSES as Record<string, number>)[error.code];
  if (common !== undefined) return common;
  const status = (error.data as { status?: unknown } | undefined)?.status;
  return typeof status === 'number' ? status : 500;
}

/** Maps a failed call to a local error a CLI can explain. */
export function forwardError(
  error: unknown,
  context: { readonly sessionId?: string } = {},
): Extract<ForwardResult<never>, { ok: false }> {
  if (error instanceof MalformedResponseError) {
    return forwardStatus(error.response.status, undefined, context);
  }
  if (!(error instanceof ORPCError)) {
    const name = error instanceof Error ? error.name : 'error';
    return {
      ok: false,
      error: 'unavailable',
      message: `could not reach the LCARS console (${name === 'TimeoutError' ? 'timed out' : name})`,
      retryable: true,
    };
  }
  return forwardStatus(errorStatus(error), serverMessage(error), context);
}

/** Maps an HTTP status, and the message the server gave with it, to a local
 * error. */
function forwardStatus(
  status: number,
  said: string | undefined,
  context: { readonly sessionId?: string },
): Extract<ForwardResult<never>, { ok: false }> {
  switch (status) {
    case 400:
      return {
        ok: false,
        error: 'invalid-request',
        message: said ?? 'the console refused the request as invalid',
        retryable: false,
      };
    case 401:
      return {
        ok: false,
        error: 'unauthorized',
        message:
          "the console refused this host's agent-events identity (401); its key or Work API grant is missing or wrong",
        retryable: false,
      };
    case 403:
      return {
        ok: false,
        error: 'forbidden',
        message:
          said ??
          (context.sessionId === undefined
            ? (said ?? 'the console refused this host (403)')
            : `session ${context.sessionId} is not a live session that LCARS telemetry reports on this host (403)`),
        retryable: false,
      };
    case 404:
      return {
        ok: false,
        error: 'not-found',
        message: 'no such subscription on this host',
        retryable: false,
      };
    case 409:
      return {
        ok: false,
        error: 'conflict',
        message:
          said ??
          'this session has too many subscriptions; remove one with lcars unwatch',
        retryable: false,
      };
    case 503:
      return {
        ok: false,
        error: 'unavailable',
        message: said ?? 'the LCARS console is temporarily unavailable',
        retryable: true,
      };
    default:
      return {
        ok: false,
        error: 'unavailable',
        message: `the LCARS console failed (HTTP ${status})`,
        retryable: status >= 500 || status === 429,
      };
  }
}

export function workApiSubscriptionForwarder(
  deps: WorkApiForwarderDeps,
): SubscriptionForwarder & { readonly client: AgentEventsClient } {
  const link = new OpenAPILink(agentEventsContract, {
    origin: deps.origin,
    url: '/api/work/v1',
    headers: async () => ({ authorization: `Bearer ${await deps.idToken()}` }),
    fetch: deps.fetch,
  });
  const client: AgentEventsClient = createORPCClient(link);
  const artifactsLink = new OpenAPILink(artifactsContract, {
    origin: deps.origin,
    url: '/api/work/v1',
    headers: async () => ({ authorization: `Bearer ${await deps.idToken()}` }),
    fetch: deps.fetch,
  });
  const artifactsClient: ArtifactsClient = createORPCClient(artifactsLink);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const call = async <T>(
    run: (signal: AbortSignal) => Promise<T>,
    context: { readonly sessionId?: string } = {},
  ): Promise<ForwardResult<T>> => {
    try {
      return { ok: true, value: await run(AbortSignal.timeout(timeoutMs)) };
    } catch (error) {
      if (error instanceof IdTokenError) {
        return {
          ok: false,
          error: 'unauthorized',
          message: `could not mint an ID token from this host's agent-events key: ${error.message}`,
          retryable: true,
        };
      }
      return forwardError(error, context);
    }
  };
  return {
    client,
    commentReceipt: (sessionId, input) =>
      call(
        (signal) => client.commentReceipt({ ...input, sessionId }, { signal }),
        { sessionId },
      ),
    subscribe: (sessionId, request, githubStream) =>
      call(
        (signal) =>
          client.subscribe(
            {
              sessionId,
              ...(githubStream ? { githubStream: true } : {}),
              key: request.key,
              ...(request.kinds === undefined ? {} : { kinds: request.kinds }),
              ...(request.until === undefined ? {} : { until: request.until }),
              ...(request.excludeSelf && { excludeSelf: true }),
              ...(request.deliver && { deliver: request.deliver }),
              ...(request.excludeActors === undefined
                ? {}
                : { excludeActors: request.excludeActors }),
            },
            { signal },
          ),
        { sessionId },
      ),
    list: (sessionId) =>
      call(async (signal) => {
        const { subscriptions } = await client.list(
          sessionId === undefined ? {} : { sessionId },
          { signal },
        );
        return subscriptions;
      }),
    unsubscribe: (id, expectedCreatedAt) =>
      call(async (signal) => {
        const { id: deleted, createdAt } = await client.unsubscribe(
          { id, ...(expectedCreatedAt && { expectedCreatedAt }) },
          { signal },
        );
        return { id: deleted, ...(createdAt && { createdAt }) };
      }),
    reportGithub: ({ createdCommentId, ...event }) =>
      call((signal) =>
        client.reportGithub(
          { event, ...(createdCommentId && { createdCommentId }) },
          { signal },
        ),
      ),
    reportOutline: (report) =>
      call((signal) => client.reportOutline(report, { signal })),
    observeOutline: (documentId, agentCreated) =>
      call((signal) =>
        client.observeOutline({ documentId, agentCreated }, { signal }),
      ),
    fallbackOutline: (deliveryId) =>
      call((signal) => client.fallbackOutline({ deliveryId }, { signal })),
    reportSession: (sessionId, kind, occurredAt) =>
      call((signal) =>
        client.reportSession({ sessionId, kind, occurredAt }, { signal }),
      ),
    reportSessionAttention: (sessionId, attention, occurredAt, terminal) =>
      call((signal) =>
        client.reportSessionAttention(
          {
            sessionId,
            attention,
            occurredAt,
            ...(terminal !== undefined && { terminal }),
          },
          { signal },
        ),
      ),
    reportSessionMessage: (report) =>
      call((signal) => client.reportSessionMessage(report, { signal })),
    artifactUpsert: (sessionId, artifact) =>
      call(
        async (signal) =>
          (
            await artifactsClient.eventsUpsert(
              { sessionId, artifact },
              { signal },
            )
          ).artifact,
        { sessionId },
      ),
    artifactList: (sessionId, limit) =>
      call(
        async (signal) => {
          const result = await artifactsClient.eventsRead(
            { sessionId, ...(limit === undefined ? {} : { limit }) },
            { signal },
          );
          return 'artifacts' in result ? result.artifacts : [];
        },
        { sessionId },
      ),
    artifactGet: (sessionId, id, uri) =>
      call(
        async (signal) => {
          const result = await artifactsClient.eventsRead(
            { sessionId, id, ...(uri && { uri }) },
            { signal },
          );
          return 'artifact' in result ? result.artifact : null;
        },
        { sessionId },
      ),
  };
}

/** A token could not be minted; distinct from the console refusing one. */
export class IdTokenError extends Error {
  override name = 'IdTokenError';
}

export interface IdTokenClientLike {
  getRequestHeaders(): Promise<Headers>;
}

/**
 * ID tokens for `audience` from a service-account key file. The client is
 * created on first use and caches its token until shortly before it
 * expires.
 */
export function serviceAccountIdTokens(
  keyFilename: string,
  audience: string,
  createClient: (
    keyFilename: string,
    audience: string,
  ) => Promise<IdTokenClientLike> = (file, aud) =>
    new GoogleAuth({ keyFilename: file }).getIdTokenClient(aud),
): () => Promise<string> {
  let client: Promise<IdTokenClientLike> | undefined;
  return async () => {
    try {
      client ??= createClient(keyFilename, audience);
      const headers = await (await client).getRequestHeaders();
      const token = /^Bearer (\S+)$/u.exec(
        headers.get('authorization') ?? '',
      )?.[1];
      if (!token) throw new Error('no ID token in the request headers');
      return token;
    } catch (error) {
      // A failed client (an unreadable key, say) is created again next time.
      client = undefined;
      throw new IdTokenError(
        error instanceof Error ? error.message : String(error),
      );
    }
  };
}
