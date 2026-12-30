import {
  agentEventSessionIdSchema,
  agentEventSubscriptionIdSchema,
  agentEventSubscriptionRequestSchema,
  agentEventSubscriptionViewSchema,
  artifactIdSchema,
  artifactRecordSchema,
  artifactSummarySchema,
  artifactUpsertInputSchema,
  artifactUriSchema,
  commentReceiptSchema,
  MAX_ARTIFACT_LIST_LIMIT,
} from '@agent-lcars/work';
import { z } from 'zod';

import { callEventsSocket, type SocketCallResult } from './local-socket-client';

/**
 * The local protocol between `lcars watch|watches|unwatch` and this host's
 * delivery agent (#3538).
 *
 * One connection carries one request line and one response line, each a
 * JSON object. The socket lives in a directory under the user's runtime
 * directory that only the user can enter (mode 0700) and is itself mode
 * 0600, so only processes running as the same user (or root) can connect.
 * Node exposes no peer-credential check (`SO_PEERCRED`) for Unix sockets,
 * so those permissions are the whole local access check. The host is never
 * part of a request: the agent's own Google identity names it to the
 * console.
 *
 * This module is loaded by the CLI bundle, so it must not import the agent's
 * Google clients.
 */
export {
  EVENTS_SOCKET_DIRECTORY,
  EVENTS_SOCKET_FILE,
  eventsSocketPath,
  MAX_LOCAL_LINE_BYTES,
} from './local-socket-client';

export const localRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    version: z.literal(1),
    op: z.literal('hook-notice'),
    sessionId: agentEventSessionIdSchema,
    address: z
      .string()
      .regex(/^t[a-z0-9]+$/u)
      .optional(),
    receipt: z.uuid().optional(),
  }),
  commentReceiptSchema.extend({
    version: z.literal(1),
    op: z.literal('comment-receipt'),
    sessionId: agentEventSessionIdSchema,
  }),
  agentEventSubscriptionRequestSchema.extend({
    version: z.literal(1),
    op: z.literal('subscribe'),
    sessionId: agentEventSessionIdSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    op: z.literal('list'),
    /** Absent: every subscription on this host. */
    sessionId: agentEventSessionIdSchema.optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    op: z.literal('unsubscribe'),
    id: agentEventSubscriptionIdSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    op: z.literal('artifact-upsert'),
    sessionId: agentEventSessionIdSchema,
    artifact: artifactUpsertInputSchema,
  }),
  z.strictObject({
    version: z.literal(1),
    op: z.literal('artifact-list'),
    sessionId: agentEventSessionIdSchema,
    limit: z.number().int().min(1).max(MAX_ARTIFACT_LIST_LIMIT).optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    op: z.literal('artifact-get'),
    sessionId: agentEventSessionIdSchema,
    id: artifactIdSchema,
    uri: artifactUriSchema.optional(),
  }),
]);
export type LocalRequest = z.infer<typeof localRequestSchema>;

export const LOCAL_ERROR_CODES = [
  /** The agent has no agent-events key on this host. */
  'not-configured',
  /** The request failed validation, locally or in the console (400). */
  'invalid-request',
  /** The console refused the host's identity (401). */
  'unauthorized',
  /** The session is not live on this host by its telemetry (403). */
  'forbidden',
  /** No such subscription on this host (404). */
  'not-found',
  /** Too many subscriptions for the session (409). */
  'conflict',
  /** The console could not be reached or failed; try again. */
  'unavailable',
] as const;
export type LocalErrorCode = (typeof LOCAL_ERROR_CODES)[number];

export const localResponseSchema = z.union([
  z.strictObject({ ok: z.literal(true), recorded: z.boolean() }),
  z.strictObject({
    ok: z.literal(true),
    hookNotice: z
      .strictObject({ receipt: z.uuid(), text: z.string() })
      .nullable(),
  }),
  z.strictObject({
    ok: z.literal(true),
    subscription: agentEventSubscriptionViewSchema,
  }),
  z.strictObject({
    ok: z.literal(true),
    subscriptions: z.array(agentEventSubscriptionViewSchema),
  }),
  z.strictObject({
    ok: z.literal(true),
    deleted: agentEventSubscriptionIdSchema,
    alreadyEnded: z
      .strictObject({
        key: z.string().min(1).max(256),
        kind: z.string().min(1).max(64),
        occurredAt: z.iso.datetime(),
      })
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(true),
    artifact: artifactSummarySchema,
  }),
  z.strictObject({
    ok: z.literal(true),
    artifacts: z.array(artifactSummarySchema),
  }),
  z.strictObject({
    ok: z.literal(true),
    artifact: artifactRecordSchema.nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum(LOCAL_ERROR_CODES),
    message: z.string().max(1024),
  }),
]);
export type LocalResponse = z.infer<typeof localResponseSchema>;

export type LocalCallResult = SocketCallResult<LocalResponse>;

export function callEventsAgent(
  socketPath: string,
  request: LocalRequest,
  options?: Parameters<typeof callEventsSocket>[3],
): Promise<LocalCallResult> {
  return callEventsSocket(
    socketPath,
    request,
    (raw) => localResponseSchema.safeParse(raw).data,
    options,
  );
}
