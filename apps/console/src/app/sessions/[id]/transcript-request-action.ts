'use server';

import { agentEventSessionIdSchema } from '@agent-lcars/work';

import { auth } from '@/auth';
import { requestTranscript } from '@/lib/archive-request';
import { createAdminAction } from '@/lib/auth-guards';

const requireAdmin = createAdminAction(auth);

/** Asks the session's host for its latest transcript. Returns the host asked. */
export async function requestTranscriptAction(
  sessionId: unknown,
): Promise<string | undefined> {
  await requireAdmin();
  const id = agentEventSessionIdSchema.safeParse(sessionId).data;
  try {
    return id && (await requestTranscript(id))?.host;
  } catch {
    return undefined;
  }
}
