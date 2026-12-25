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
  { ok: true; messages: SessionMessageView[] } | { ok: false; error: string };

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
  if (created === 'created') {
    try {
      await deps.publisher.publish(Buffer.from(JSON.stringify(message)), {
        host,
        source: SESSION_MESSAGE_SOURCE,
        delivery_id: messageId,
      });
    } catch (error) {
      logger.error('agent-lcars: failed to publish a session message:', error);
      await deps.store.settle({
        sessionId,
        messageId,
        outcome: 'unsent',
        now: deps.now(),
      });
      return {
        ok: false,
        error: 'The message could not be sent. Nothing left the Console.',
      };
    }
  }
  // `duplicate`: the same message sent twice. It was stored and published
  // once; answer with the session's messages as they stand. One the Console
  // could not publish is not a duplicate: it was stored again above.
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
