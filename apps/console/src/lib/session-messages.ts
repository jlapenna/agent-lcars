import 'server-only';

import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  displayLiveness,
  HARNESS_TERMINAL,
  HARNESS_TRANSCRIPT,
  isActiveLiveness,
  type SessionDoc,
} from '@agent-lcars/telemetry';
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
import {
  sessionMessagePending,
  type SessionMessageStore,
  sessionMessageStore,
} from './session-message-store';
import {
  sessionMessageStatus,
  sessionMessageStatusLabel,
  sessionMessageTyped,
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
  /** `messages` when the attempt changed what the session's page lists.
   * `renew` when this message can no longer be sent: the same draft sent
   * again is a new message. */
  | {
      ok: false;
      error: string;
      messages?: SessionMessageView[];
      renew?: true;
    };

/** gRPC statuses with which the topic rejects a publication outright:
 * INVALID_ARGUMENT, NOT_FOUND, PERMISSION_DENIED and UNAUTHENTICATED. Every
 * other failure (a deadline, a lost connection, an unavailable service)
 * leaves it unknown whether the message was accepted. */
const REJECTED_PUBLICATION = new Set([3, 5, 7, 16]);

function publicationRejected(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && REJECTED_PUBLICATION.has(code);
}

/** Agents whose host can tell that a quiet session still holds its terminal. */
const MESSAGED_WHILE_QUIET: ReadonlySet<unknown> = new Set(
  DISPATCH_PIPELINES.filter(
    (pipeline) => HARNESS_TERMINAL[pipeline].reportsConversationSwitch,
  ).map((pipeline) => HARNESS_TRANSCRIPT[pipeline].agent),
);

/** The host a session can be messaged on: a CLI session with no recorded
 * end. An agent that does not report a conversation switch keeps the
 * display's hour, because its host would type the message into whichever
 * conversation the terminal now shows (docs/lifecycle/operator-messages.md,
 * "Sending"). */
export function sessionMessageHost(
  doc: SessionDoc | undefined,
  now: Date,
): string | undefined {
  if (doc?.source !== 'cli') return undefined;
  if (doc.liveness === 'ended' || doc.liveness === 'stale') return undefined;
  const reachable =
    MESSAGED_WHILE_QUIET.has(doc.agent) ||
    isActiveLiveness(
      displayLiveness(
        doc.liveness,
        doc.lastActivityAt,
        now.toISOString(),
        doc.observedAt,
      ),
    );
  return reachable ? doc.host?.toLowerCase() || undefined : undefined;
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
  // The same message sent again. `duplicate`: it is no longer wanted, and
  // what the sender is told depends on what became of it. `retry`: it has
  // no outcome and has not expired, and the store counted this publication.
  let wire = message;
  if (created !== 'created') {
    const messages = await deps.store.list(sessionId);
    const stored = messages.find((entry) => entry.messageId === messageId);
    const status = stored && sessionMessageStatus(stored, now);
    // Typed already: sending it again is done.
    if (status && sessionMessageTyped(status))
      return { ok: true, messages: sessionMessageViews(messages, now) };
    // An outcome that typed nothing may have arrived since the store
    // looked: that message is finished too.
    if (!stored || created === 'duplicate' || stored.outcome !== undefined)
      return {
        ok: false,
        renew: true,
        error: `${
          !stored || stored.outcome === undefined
            ? 'This message expired before its host answered'
            : sessionMessageStatusLabel({
                ...stored,
                status: stored.outcome,
              }).replace(/\.$/, '')
        }. Send it again to send it as a new message.`,
        messages: sessionMessageViews(messages, now),
      };
    // Published again as it was stored, under the id its host types at
    // most once, so this answer never rests on a publication nobody saw
    // succeed.
    wire = sessionMessageSchema.parse({
      messageId,
      sessionId,
      host: stored.host,
      author: stored.author,
      text: stored.text,
      createdAt: stored.createdAt,
      expiresAt: stored.expiresAt,
    } satisfies SessionMessage);
  }
  try {
    await deps.publisher.publish(Buffer.from(JSON.stringify(wire)), {
      host: wire.host,
      source: SESSION_MESSAGE_SOURCE,
      delivery_id: messageId,
    });
  } catch (error) {
    logger.error('agent-lcars: failed to publish a session message:', error);
    // The store decides what one failure means: a rejection proves that
    // nothing left only when no other publication of the message is under
    // way, was accepted or failed some other way. A failure it could not
    // record proves nothing either.
    const unsent = await deps.store
      .recordPublication(
        sessionId,
        messageId,
        publicationRejected(error) ? 'rejected' : 'uncertain',
        deps.now(),
      )
      .catch((recording: unknown) => {
        logger.error(
          'agent-lcars: failed to record a failed session message publication:',
          recording,
        );
        return false;
      });
    const messages = await listed(deps, sessionId);
    return {
      ok: false,
      error: unsent
        ? 'The message could not be sent. Nothing left the Console.'
        : 'The Console could not confirm that the message left. It may still reach the session, so it is listed until its host answers or it expires. Send it again unchanged to retry.',
      ...(messages && { messages }),
    };
  }
  // The topic has it, so its host may type it: from here on the send has
  // succeeded, whatever becomes of the Console's own record of that.
  await deps.store
    .recordPublication(sessionId, messageId, 'accepted', deps.now())
    .catch((recording: unknown) =>
      logger.error(
        'agent-lcars: failed to record an accepted session message publication:',
        recording,
      ),
    );
  return {
    ok: true,
    messages:
      (await listed(deps, sessionId)) ??
      // At least the message just sent, so its page starts following it.
      sessionMessageViews([wire], deps.now()),
  };
}

/** The session's messages, or undefined when they cannot be read now. */
async function listed(
  deps: Pick<SessionMessageDeps, 'store' | 'now'>,
  sessionId: string,
): Promise<SessionMessageView[] | undefined> {
  try {
    return await readSessionMessages(deps, sessionId);
  } catch (error) {
    logger.error('agent-lcars: failed to read session messages:', error);
    return undefined;
  }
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
