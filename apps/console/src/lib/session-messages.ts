import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  agentEventSessionIdSchema,
  normalizeSessionMessageText,
  SESSION_MESSAGE_SOURCE,
  SESSION_MESSAGE_TTL_MS,
  type SessionMessage,
  sessionMessageSchema,
  sessionMessageTextSchema,
} from '@agent-lcars/work';
import { z } from 'zod';

import {
  type AgentEventPublisher,
  defaultAgentEventPublisher,
} from './agent-event-routing';
import { sessionLiveOnHost } from './agent-event-subscriptions-router';
import {
  sessionMessagePending,
  type SessionMessageStore,
  sessionMessageStore,
} from './session-message-store';
import {
  type SessionMessageView,
  sessionMessageViews,
} from './session-message-view';
import { sessionForResume } from './work-sessions';

/**
 * Sends an admin's message to a live workstation session
 * (docs/lifecycle-systems.md, "Operator messages to local sessions"). The
 * caller has already established that the sender is an admin.
 */
export interface SessionMessageDeps {
  store: SessionMessageStore;
  publisher: AgentEventPublisher;
  getSessionDoc: (sessionId: string) => Promise<SessionDoc | undefined>;
  now: () => Date;
}

export const defaultSessionMessageDeps: SessionMessageDeps = {
  store: sessionMessageStore,
  publisher: defaultAgentEventPublisher,
  getSessionDoc: sessionForResume,
  now: () => new Date(),
};

export type SendSessionMessageResult =
  | { ok: true; messages: SessionMessageView[] }
  /** `messages` when the attempt changed what the session's page lists. */
  | { ok: false; error: string; messages?: SessionMessageView[] };

/** gRPC statuses with which the topic rejects a publication outright:
 * INVALID_ARGUMENT, NOT_FOUND, PERMISSION_DENIED and UNAUTHENTICATED. Every
 * other failure (a deadline, a lost connection, an unavailable service)
 * leaves it unknown whether the message was accepted. */
const REJECTED_PUBLICATION = new Set([3, 5, 7, 16]);

function publicationRejected(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && REJECTED_PUBLICATION.has(code);
}

/** The host a session can be messaged on: a CLI session its telemetry
 * shows as live or idle there. */
export function sessionMessageHost(
  doc: SessionDoc | undefined,
  now: Date,
): string | undefined {
  const host = doc?.source === 'cli' ? doc.host?.toLowerCase() : undefined;
  return host && sessionLiveOnHost(doc, host, now) ? host : undefined;
}

const inputSchema = z.strictObject({
  sessionId: agentEventSessionIdSchema,
  messageId: z.uuid(),
  text: z.string().max(64_000),
});

export async function sendSessionMessage(
  deps: SessionMessageDeps,
  author: string,
  input: unknown,
): Promise<SendSessionMessageResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Invalid message.' };
  const text = sessionMessageTextSchema.safeParse(
    normalizeSessionMessageText(parsed.data.text),
  );
  if (!text.success)
    return {
      ok: false,
      error:
        'A message is 1 to 4,000 characters, with no control characters other than new lines.',
    };
  const { sessionId, messageId } = parsed.data;
  const now = deps.now();
  const host = sessionMessageHost(await deps.getSessionDoc(sessionId), now);
  if (!host)
    return {
      ok: false,
      error:
        'This session is not live on a workstation, so it cannot be messaged.',
    };
  const built = sessionMessageSchema.safeParse({
    messageId,
    sessionId,
    host,
    author,
    text: text.data,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_MESSAGE_TTL_MS).toISOString(),
  } satisfies SessionMessage);
  if (!built.success) return { ok: false, error: 'Invalid message.' };
  const message = built.data;

  const created = await deps.store.create(message, now);
  if (created === 'pending')
    return {
      ok: false,
      error: 'An earlier message to this session is still on its way.',
    };
  if (created === 'conflict')
    return {
      ok: false,
      error:
        'This message was already sent with other text. Write it as a new message.',
    };
  // `duplicate`: the same message sent twice. While it has no outcome it is
  // published again, as it was stored and under the id its host types at
  // most once, so this answer never rests on a publication nobody saw
  // succeed.
  const stored =
    created === 'created'
      ? undefined
      : (await deps.store.list(sessionId)).find(
          (entry) => entry.messageId === messageId,
        );
  const wire =
    created === 'created'
      ? message
      : stored && sessionMessagePending(stored, now)
        ? sessionMessageSchema.parse({
            messageId,
            sessionId,
            host: stored.host,
            author: stored.author,
            text: stored.text,
            createdAt: stored.createdAt,
            expiresAt: stored.expiresAt,
          } satisfies SessionMessage)
        : undefined;
  if (wire) {
    try {
      await deps.publisher.publish(Buffer.from(JSON.stringify(wire)), {
        host: wire.host,
        source: SESSION_MESSAGE_SOURCE,
        delivery_id: messageId,
      });
    } catch (error) {
      logger.error('agent-lcars: failed to publish a session message:', error);
      // Only a first publication the topic rejected is known not to have
      // left. After an uncertain one, a later rejection proves nothing.
      if (created === 'created' && publicationRejected(error)) {
        await deps.store.settle({
          sessionId,
          messageId,
          outcome: 'unsent',
          now: deps.now(),
        });
        return {
          ok: false,
          error: 'The message could not be sent. Nothing left the Console.',
          messages: await readSessionMessages(deps, sessionId),
        };
      }
      await deps.store.markPublication(sessionId, messageId, true);
      return {
        ok: false,
        error:
          'The Console could not confirm that the message left. It may still reach the session, so it is listed until its host answers or it expires. Send it again unchanged to retry.',
        messages: await readSessionMessages(deps, sessionId),
      };
    }
    if (stored?.publishUncertain)
      await deps.store.markPublication(sessionId, messageId, false);
  }
  return { ok: true, messages: await readSessionMessages(deps, sessionId) };
}

/** A session's most recent messages for its page, newest first. */
export async function readSessionMessages(
  deps: Pick<SessionMessageDeps, 'store' | 'now'>,
  sessionId: string,
): Promise<SessionMessageView[]> {
  return sessionMessageViews(await deps.store.list(sessionId), deps.now());
}

/** Whether a session has a message whose outcome is still awaited. */
export async function sessionMessageInFlight(
  deps: Pick<SessionMessageDeps, 'store' | 'now'>,
  sessionId: string,
): Promise<boolean> {
  const now = deps.now();
  return (await deps.store.list(sessionId)).some((message) =>
    sessionMessagePending(message, now),
  );
}

/** What a session's page shows about messages: who would type one, and the
 * recent ones. Undefined for a session that is not a workstation session. */
export interface SessionMessagePanel {
  /** Undefined when the session cannot be messaged now. */
  target?: { sessionId: string; title: string; host: string };
  recent: SessionMessageView[];
}

export async function sessionMessagePanel(
  doc: SessionDoc,
  now: Date,
  deps: Pick<SessionMessageDeps, 'store'> = defaultSessionMessageDeps,
): Promise<SessionMessagePanel | undefined> {
  if (doc.source !== 'cli') return undefined;
  const host = sessionMessageHost(doc, now);
  let recent: SessionMessageView[] = [];
  try {
    recent = sessionMessageViews(await deps.store.list(doc.sessionId), now);
  } catch (error) {
    logger.error('agent-lcars: failed to read session messages:', error);
  }
  return {
    ...(host && {
      target: {
        sessionId: doc.sessionId,
        title: doc.title ?? doc.branch ?? `Session on ${host}`,
        host,
      },
    }),
    recent,
  };
}
