import { z } from 'zod';

import { agentEventSessionIdSchema } from './agent-events';

/**
 * A message an admin sends from the Console to a live workstation session
 * (docs/lifecycle-systems.md, "Operator messages to local sessions"). The
 * session's host types it into the session's terminal as a new turn.
 *
 * This is the operator's own instruction, so it shares nothing with an
 * event notice but the host's Pub/Sub subscription.
 */

/** Pub/Sub `source` attribute that marks a message for the host agent. */
export const SESSION_MESSAGE_SOURCE = 'operator-message';
/** A message is typed within this long of being written, or not at all. */
export const SESSION_MESSAGE_TTL_MS = 5 * 60_000;
/** How long past its expiry the Console still waits for an outcome. */
export const SESSION_MESSAGE_ANSWER_GRACE_MS = 60_000;
export const SESSION_MESSAGE_MAX_CHARS = 4_000;
/** The first words of a typed message. They keep a leading `/` or `!` in
 * the text from being read as a harness command. */
export const SESSION_MESSAGE_PREFIX = '[lcars-operator]';

/** Control and formatting characters a terminal or a reader could be misled
 * by: C0 other than a newline, DEL, C1, line and paragraph separators, and
 * the bidirectional overrides and isolates. */
const UNSAFE_TEXT =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

/** What the composer's text becomes before it is validated: one kind of
 * newline, no tabs, no surrounding blank space. */
export function normalizeSessionMessageText(raw: string): string {
  return raw.replace(/\r\n?/gu, '\n').replace(/\t/gu, ' ').trim();
}

export const sessionMessageTextSchema = z
  .string()
  .min(1)
  .max(SESSION_MESSAGE_MAX_CHARS)
  .refine((text) => !UNSAFE_TEXT.test(text), {
    message: 'Control characters other than a newline are not allowed',
  })
  .refine((text) => text === text.trim(), {
    message: 'Text must not begin or end with blank space',
  });

const hostSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u);
/** A GitHub login, the only kind of admin the Console knows. */
const authorSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u);

/** The body the Console publishes and the host validates again. */
export const sessionMessageSchema = z.strictObject({
  messageId: z.uuid(),
  sessionId: agentEventSessionIdSchema,
  host: hostSchema,
  author: authorSchema,
  text: sessionMessageTextSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type SessionMessage = z.infer<typeof sessionMessageSchema>;

/** Exactly what the host types. */
export function renderSessionMessage(
  message: Pick<SessionMessage, 'author' | 'text'>,
): string {
  return `${SESSION_MESSAGE_PREFIX} ${message.author} sent this from the LCARS Console:\n${message.text}`;
}

/**
 * What became of a message, as its host reports it:
 *
 * - `delivered`: typed, and the session started a turn.
 * - `unconfirmed`: typed, but no turn was seen to start.
 * - `busy`: the session was working or on a dialog until the message
 *   expired; not typed.
 * - `expired`: it expired before the host could type it, and the session
 *   was not seen busy; not typed.
 * - `undeliverable`: the session cannot be typed into; `reason` says why.
 * - `refused`: the host has operator messages turned off; not typed.
 * - `failed`: the host could not type it, or could not tell whether it did.
 */
export const SESSION_MESSAGE_OUTCOMES = [
  'delivered',
  'unconfirmed',
  'busy',
  'expired',
  'undeliverable',
  'refused',
  'failed',
] as const;
export const sessionMessageOutcomeSchema = z.enum(SESSION_MESSAGE_OUTCOMES);
export type SessionMessageOutcome = z.infer<typeof sessionMessageOutcomeSchema>;

/** A short machine word, such as a delivery's undeliverable reason. */
export const sessionMessageReasonSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/u);

export const sessionMessageReportSchema = z.strictObject({
  sessionId: agentEventSessionIdSchema,
  messageId: z.uuid(),
  outcome: sessionMessageOutcomeSchema,
  reason: sessionMessageReasonSchema.optional(),
  /** When the host settled the message. */
  occurredAt: z.iso.datetime(),
});
export type SessionMessageReport = z.infer<typeof sessionMessageReportSchema>;
