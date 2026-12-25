'use server';

import { agentEventSessionIdSchema } from '@agent-lcars/work';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { isAdminGithubLogin } from '@/lib/deployment';
import type { SessionMessageView } from '@/lib/session-message-view';
import {
  defaultSessionMessageDeps,
  readSessionMessages,
  sendSessionMessage,
  type SendSessionMessageResult,
} from '@/lib/session-messages';

const requireAdmin = createAdminAction(auth);

/**
 * The sender, checked against the admin list as it is now. The session's
 * own admin claim was computed at sign-in, and a message is typed into a
 * workstation's terminal, so a login removed since must not send one.
 * Server Actions accept same-origin POSTs only.
 */
async function requireCurrentAdmin(): Promise<string> {
  const session = await requireAdmin();
  const login = session.user.login;
  if (!login || !isAdminGithubLogin(login)) throw new Error('Unauthorized');
  return login;
}

/** Sends an admin's message to a live workstation session. */
export async function sendSessionMessageAction(
  input: unknown,
): Promise<SendSessionMessageResult> {
  const author = await requireCurrentAdmin();
  try {
    return await sendSessionMessage(defaultSessionMessageDeps, author, input);
  } catch {
    return { ok: false, error: 'The message could not be sent.' };
  }
}

/** A session's recent messages and their outcomes, for its page. */
export async function readSessionMessagesAction(
  sessionId: unknown,
): Promise<SessionMessageView[] | undefined> {
  await requireCurrentAdmin();
  const parsed = agentEventSessionIdSchema.safeParse(sessionId);
  if (!parsed.success) return undefined;
  try {
    return await readSessionMessages(defaultSessionMessageDeps, parsed.data);
  } catch {
    return undefined;
  }
}
