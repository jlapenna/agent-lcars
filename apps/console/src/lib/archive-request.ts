import 'server-only';

import { logger } from '@agent-lcars/logging';
import { isClaudeSubagentSessionId } from '@agent-lcars/telemetry';
import {
  ARCHIVE_REQUEST_SOURCE,
  ARCHIVE_REQUEST_TTL_MS,
  archiveRequestSchema,
} from '@agent-lcars/work';

import { defaultAgentEventPublisher } from './agent-event-routing';
import { readSessionDoc } from './work-sessions';

const REPEAT_MS = 60_000;
/** When this instance last asked for each session, and the copy it had then. */
const lastAsked = new Map<string, { at: number; uploadedAt?: string }>();

export interface TranscriptRequest {
  /** The host asked, absent when there is nothing newer to ask for. */
  host?: string;
  /** The present copy's time. */
  uploadedAt?: string;
}

/** Asks a local session's host to upload it now, if it has activity newer than
 * its archived copy. Undefined for an unknown session. */
export async function requestTranscript(
  sessionId: string,
): Promise<TranscriptRequest | undefined> {
  const session = await readSessionDoc(sessionId);
  if (!session) return undefined;
  const archive = session.transcriptArchive;
  const present = archive?.status === 'available' && {
    uploadedAt: archive.uploadedAt,
  };
  const now = Date.now();
  const request = archiveRequestSchema.safeParse({
    sessionId,
    host: session.source === 'cli' ? session.host?.toLowerCase() : undefined,
    expiresAt: new Date(now + ARCHIVE_REQUEST_TTL_MS).toISOString(),
  }).data;
  if (
    !request ||
    archive?.status === 'deleted' ||
    // Stored with its parent, which is another session to the host.
    isClaudeSubagentSessionId(sessionId) ||
    (archive &&
      Date.parse(session.lastActivityAt) <= Date.parse(archive.uploadedAt))
  )
    return { ...present };
  for (const [id, { at }] of lastAsked)
    if (now - at >= REPEAT_MS) lastAsked.delete(id);
  const last = lastAsked.get(sessionId);
  // Answered already, so nothing is on its way.
  if (last && last.uploadedAt !== archive?.uploadedAt) return { ...present };
  if (!last) {
    lastAsked.set(sessionId, { at: now, uploadedAt: archive?.uploadedAt });
    try {
      await defaultAgentEventPublisher.publish(
        Buffer.from(JSON.stringify(request)),
        { host: request.host, source: ARCHIVE_REQUEST_SOURCE },
      );
    } catch (error) {
      lastAsked.delete(sessionId);
      logger.error(
        'agent-lcars: failed to ask a host for a transcript: %s',
        String(error),
      );
      return { ...present };
    }
  }
  return { host: request.host, ...present };
}
