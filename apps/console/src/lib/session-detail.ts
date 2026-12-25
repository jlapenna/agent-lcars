import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  LIVE_TRANSCRIPT_BYTES,
  LIVE_TRANSCRIPT_LEASE_MS,
  liveTranscriptObject,
  parseTranscriptTimeline,
  type SessionDoc,
} from '@agent-lcars/telemetry';
import {
  fetchSessionTranscript,
  getAgentSessionTranscriptsBucketName,
  getAgentTelemetryReaderFirestore,
  getSessionDoc,
} from '@agent-lcars/telemetry/server';
import { isE2eTesting } from '@agent-lcars/util-server';

import { getE2eTranscript } from './e2e-transcript-fixtures';
import {
  getSessionTranscript,
  resolveSessionTranscriptTarget,
  type SessionTranscriptResult,
} from './session-transcript';

export interface LiveWindow extends SessionTranscriptResult {
  expiresAt: string;
  truncated: boolean;
}

export async function getLiveWindow(
  doc: SessionDoc,
): Promise<LiveWindow | undefined> {
  if (doc.source !== 'cli' || !doc.repo || !doc.host) return;
  const live = doc.cliTranscriptArchive?.live;
  if (
    !live ||
    live.host !== doc.host ||
    live.agent !== doc.agent ||
    live.repo !== doc.repo.owner + '/' + doc.repo.name ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(doc.sessionId) ||
    typeof live.revision !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(live.revision)
  )
    return;
  const remaining = Date.parse(live.expiresAt) - Date.now();
  if (!(remaining > 0 && remaining <= LIVE_TRANSCRIPT_LEASE_MS)) return;
  const object = liveTranscriptObject(doc.agent, doc.sessionId, live.revision);
  const window = { expiresAt: live.expiresAt, truncated: live.truncated };
  try {
    const raw = isE2eTesting()
      ? getE2eTranscript('gs://e2e-transcripts/' + object)
      : await fetchSessionTranscript(
          'gs://' + getAgentSessionTranscriptsBucketName() + '/' + object,
          LIVE_TRANSCRIPT_BYTES,
        );
    if (raw === undefined) return;
    const latest = await getSessionDoc(
      await getAgentTelemetryReaderFirestore(),
      doc.sessionId,
    );
    if (
      latest?.source !== 'cli' ||
      latest.host !== live.host ||
      latest.agent !== live.agent ||
      latest.repo?.owner !== doc.repo.owner ||
      latest.repo?.name !== doc.repo.name ||
      latest.cliTranscriptArchive?.live?.publisher !== live.publisher ||
      latest.cliTranscriptArchive?.live?.revision !== live.revision ||
      Date.parse(live.expiresAt) <= Date.now()
    )
      return;
    const { events, hadUnparseableLines } = parseTranscriptTimeline(
      raw,
      doc.agent,
    );
    return {
      ...window,
      events: events.slice(-250),
      truncated: live.truncated || events.length > 250,
      ...(hadUnparseableLines && {
        warning: 'Some live records could not be read.',
      }),
    };
  } catch {
    return {
      ...window,
      events: [],
      warning: 'Live transcript temporarily unavailable.',
    };
  }
}

export type SessionDetailResult =
  | {
      status: 'ok';
      doc: SessionDoc;
      transcript?: SessionTranscriptResult;
      live?: LiveWindow;
    }
  | { status: 'not-found' }
  | { status: 'error'; warning: string };

/**
 * Loads everything the /sessions/[id] detail page needs: the doc itself,
 * plus the first page of its renderable archived transcript (CLI archives
 * require unexpired consent; subsequent pages load incrementally via
 * `/api/sessions/[id]/transcript`).
 *
 * Two distinct failure modes are kept separate (see `SessionDetailResult`)
 * because the page treats them differently: a genuinely-missing doc is a
 * real 404 (`notFound()`), while a Firestore read failure is a degraded
 * page (a warning banner, still a 200 - matching every other fetcher in
 * this app). A transcript-fetch failure never reaches this level at all -
 * `getSessionTranscript` already absorbs it into its own `warning` field, so
 * the header still renders even when the transcript can't be shown.
 *
 * The persisted renderable flag gates the normal transcript archive. OpenCode
 * also has a separate full export for resume; that envelope is renderable even
 * on older docs captured before the timeline parser existed. Reading it never
 * changes the archive or the provider identity.
 */
export async function getSessionDetail(
  sessionId: string,
): Promise<SessionDetailResult> {
  let doc: SessionDoc | undefined;
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    doc = await getSessionDoc(firestore, sessionId);
  } catch (error) {
    logger.error('agent-lcars: failed to load session detail:', error);
    return {
      status: 'error',
      warning: 'Session detail unavailable (agent-telemetry store failed).',
    };
  }

  if (!doc) {
    return { status: 'not-found' };
  }

  const target = resolveSessionTranscriptTarget(doc);
  const transcript: SessionTranscriptResult | undefined =
    target.status === 'eligible'
      ? await getSessionTranscript(target.transcriptGcsUri, target.agent, {
          snapshotId: target.snapshotId,
          maxSingleLineBytes: target.maxSingleLineBytes,
          latest: true,
        })
      : target.status === 'expired'
        ? { events: [], warning: target.warning }
        : undefined;

  const live = await getLiveWindow(doc);
  return {
    status: 'ok',
    doc,
    ...(transcript && { transcript }),
    ...(live && { live }),
  };
}
