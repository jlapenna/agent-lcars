import { SESSION_MESSAGE_ANSWER_GRACE_MS } from '@agent-lcars/work';

import type {
  StoredSessionMessage,
  StoredSessionMessageOutcome,
} from './session-message-store';

/** The session page shows this many messages. */
export const SESSION_MESSAGES_SHOWN = 5;

/** `sending`: no outcome yet. `unanswered`: none arrived in time, so the
 * host's agent is offline or older than this contract. */
export type SessionMessageStatus =
  StoredSessionMessageOutcome | 'sending' | 'unanswered';

/** One message as the session page shows it. Plain data: it crosses from a
 * server action to the browser. */
export interface SessionMessageView {
  messageId: string;
  host: string;
  author: string;
  text: string;
  createdAt: string;
  status: SessionMessageStatus;
  reason?: string;
  /** The Console could not tell whether its publication left. */
  sendUnconfirmed?: true;
}

export function sessionMessageStatus(
  message: StoredSessionMessage,
  now: Date,
): SessionMessageStatus {
  if (message.outcome) return message.outcome;
  return now.getTime() <
    Date.parse(message.expiresAt) + SESSION_MESSAGE_ANSWER_GRACE_MS
    ? 'sending'
    : 'unanswered';
}

/** `messages` newest first, as the store lists them. */
export function sessionMessageViews(
  messages: readonly StoredSessionMessage[],
  now: Date,
): SessionMessageView[] {
  return messages.slice(0, SESSION_MESSAGES_SHOWN).map((message) => ({
    messageId: message.messageId,
    host: message.host,
    author: message.author,
    text: message.text,
    createdAt: message.createdAt,
    status: sessionMessageStatus(message, now),
    ...(message.reason && { reason: message.reason }),
    ...(message.publishUncertain && { sendUnconfirmed: true as const }),
  }));
}

const UNDELIVERABLE: Readonly<Record<string, string>> = {
  'unknown-session': 'the workstation has no record of this session',
  'session-ended': 'the session has ended',
  'not-addressable':
    'the session is not in a terminal the workstation can type into',
  'terminal-gone': 'its terminal has closed',
  'foreground-changed': 'its terminal now runs something else',
  'conversation-switched': 'its terminal now shows another conversation',
  'no-status': 'its program does not report when it is ready',
};

const FAILED: Readonly<Record<string, string>> = {
  interrupted: "the workstation's agent restarted while delivering it",
  'send-failed': 'the terminal did not confirm the text',
  'terminal-unavailable': 'the workstation could not read the terminal',
  'codex-unavailable': 'Codex could not be reached',
  'codex-refused': 'Codex refused the message',
};

/** What became of a message, in words. */
export function sessionMessageStatusLabel(
  view: Pick<
    SessionMessageView,
    'status' | 'reason' | 'host' | 'sendUnconfirmed'
  >,
): string {
  switch (view.status) {
    case 'sending':
      return view.sendUnconfirmed
        ? `The Console could not confirm this left. It may still be typed: waiting for ${view.host} to answer or for it to expire.`
        : 'Sending…';
    case 'delivered':
      return 'Typed into the session';
    case 'unconfirmed':
      return 'Typed; no turn seen. Open the session to check.';
    case 'busy':
      return 'Not typed: the session was busy until the message expired';
    case 'expired':
      return 'Not typed: it reached the workstation too late';
    case 'undeliverable':
      return `Not typed: ${UNDELIVERABLE[view.reason ?? ''] ?? view.reason ?? 'the session cannot be typed into'}`;
    case 'refused':
      return `Messages are off on ${view.host}. Turn them on there with: lcars session messages on`;
    case 'failed':
      // The host cannot always tell whether the text reached the terminal.
      return `Delivery failed${FAILED[view.reason ?? ''] ? `: ${FAILED[view.reason ?? '']}` : ''}. Open the session to check.`;
    case 'unsent':
      return 'Not sent: nothing left the Console';
    case 'unanswered':
      return view.sendUnconfirmed
        ? `Probably not sent: the Console could not confirm it left, and ${view.host} never answered`
        : `No answer from ${view.host}: its agent is offline or out of date`;
  }
}

/** Whether a status is final and means the text reached the terminal. */
export function sessionMessageTyped(status: SessionMessageStatus): boolean {
  return status === 'delivered' || status === 'unconfirmed';
}
