import 'server-only';

import { logger } from '@agent-lcars/logging';

import type { SessionDetailResult } from './session-detail';
import {
  getSessionTrajectoryPreview,
  resolveSessionTranscriptTarget,
  type SessionTrajectoryPreview,
} from './session-transcript';

export type SessionLatestMessage = SessionTrajectoryPreview['messages'][number];

const LIVE_MESSAGES = 5;
const LIVE_MESSAGE_CHARS = 1200;
/** Where a message without a verifiable position leads: the recording. */
const TRANSCRIPT = '#transcript';

/**
 * The last messages of a session, for its page's Latest section
 * (docs/console-information-architecture.md, "Session page"). A session
 * being followed supplies them from its shared live window; otherwise they
 * come from the same bounded archive tail as the Inbox preview, or for an
 * OpenCode export from the transcript's own parse. A session
 * with no readable archive has none, and a failed read never takes the page
 * down.
 */
export async function sessionLatest(
  detail: Extract<SessionDetailResult, { status: 'ok' }>,
): Promise<SessionLatestMessage[]> {
  if (detail.live) {
    return detail.live.events
      .flatMap((event) =>
        event.kind === 'text' && event.text.trim() ? [event] : [],
      )
      .slice(-LIVE_MESSAGES)
      .map(({ role, text }) => ({
        role,
        anchor: TRANSCRIPT,
        text:
          text.length > LIVE_MESSAGE_CHARS
            ? text.slice(0, LIVE_MESSAGE_CHARS).trimEnd() + '…'
            : text,
      }));
  }
  const target = resolveSessionTranscriptTarget(detail.doc);
  if (target.status !== 'eligible') return [];
  // An OpenCode archive is one export that the transcript read has already
  // downloaded and parsed whole. Its last messages come from that parse and
  // the export is never fetched a second time, whatever that read returned.
  if (target.agent === 'opencode') return detail.transcript?.latest ?? [];
  try {
    const { messages } = await getSessionTrajectoryPreview(target);
    // A turn link in a paged archive is resolved by the run-bound context
    // read, which only a fleet run has. Elsewhere the page can verify a
    // position only among the events it has loaded.
    const linkable =
      detail.doc.source === 'issue-agent' || !detail.transcript?.nextCursor;
    return linkable
      ? messages
      : messages.map((message) => ({ ...message, anchor: TRANSCRIPT }));
  } catch (error) {
    logger.error(
      'agent-lcars: latest messages unreadable for session %s; serving the page without them: %s',
      detail.doc.sessionId,
      String(error),
    );
    return [];
  }
}
