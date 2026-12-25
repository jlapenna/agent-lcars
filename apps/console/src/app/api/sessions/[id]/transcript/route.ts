import { logger } from '@agent-lcars/logging';
import {
  resumeObjectPath,
  type SessionDoc,
  transcriptObjectPath,
} from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  getSessionDoc,
} from '@agent-lcars/telemetry/server';
import { NextRequest, NextResponse } from 'next/server';

import { auth } from '@/auth';
import {
  getSessionTrajectoryPreview,
  getSessionTranscript,
  getSessionTurnContext,
  parseTranscriptCursor,
  resolveSessionTranscriptTarget,
  type TranscriptPageApiResponse,
} from '@/lib/session-transcript';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Paginated transcript reader for `/sessions/[id]`. Enforces the exact same
 * admin authorization, session-level CLI consent + retention expiry,
 * `doc.renderable` / OpenCode resume export checks, and snapshot identity as
 * SSR page 1.
 */
export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.isAdmin) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const { id } = await context.params;
  if (!id || id.length > 256 || id.includes('/')) {
    return NextResponse.json(
      { error: 'Invalid session id' },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  let doc: SessionDoc | undefined;
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    doc = await getSessionDoc(firestore, id);
  } catch (error) {
    logger.error(
      'agent-lcars: failed to load session doc for transcript page:',
      error,
    );
    return NextResponse.json(
      { error: 'Session store unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  if (!doc) {
    return NextResponse.json(
      { error: 'Session not found' },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const target = resolveSessionTranscriptTarget(doc);
  if (target.status === 'expired' || target.status === 'revoked') {
    const body: TranscriptPageApiResponse = {
      events: [],
      hasMore: false,
      warning: target.warning,
    };
    return NextResponse.json(body, {
      status: 410,
      headers: NO_STORE_HEADERS,
    });
  }
  if (target.status === 'ineligible') {
    return NextResponse.json(
      { error: 'Transcript unavailable' },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const params = request.nextUrl.searchParams;
  const view = params.get('view');
  if (view === 'recent-messages' || view === 'turn-context') {
    const runId =
      view === 'turn-context' && doc.source === 'issue-agent'
        ? doc.runId
        : params.get('runId');
    if (
      !runId ||
      doc.source !== 'issue-agent' ||
      doc.runId !== runId ||
      !doc.transcriptGcsUri
    ) {
      return NextResponse.json(
        { error: 'Transcript unavailable for this run' },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }

    // A resumed session can retain a prior URI when the new upload fails.
    // Check the selected archive's object path as well as the session's run.
    const objectPath =
      target.agent === 'opencode' &&
      target.transcriptGcsUri === doc.resumeGcsUri
        ? resumeObjectPath
        : transcriptObjectPath;
    const expectedPath = objectPath({
      runId,
      adapter: doc.agent,
      sessionId: doc.sessionId,
    });
    const actualPath = /^gs:\/\/[^/]+\/(.+)$/u.exec(
      target.transcriptGcsUri,
    )?.[1];
    if (actualPath !== expectedPath) {
      return NextResponse.json(
        { error: 'Transcript unavailable for this run' },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }
    try {
      if (view === 'turn-context') {
        const position = params.get('fromEnd');
        if (
          !position ||
          !/^[1-9]\d{0,8}$/.test(position) ||
          !params.get('snapshot')
        ) {
          return NextResponse.json(
            { error: 'Invalid message position' },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }
        if (params.get('snapshot') !== target.snapshotId) {
          return NextResponse.json(
            { warning: 'Transcript snapshot changed. Reload the session.' },
            { status: 409, headers: NO_STORE_HEADERS },
          );
        }
        const context = await getSessionTurnContext(target, Number(position));
        return context
          ? NextResponse.json(context, { headers: NO_STORE_HEADERS })
          : NextResponse.json(
              { error: 'Message unavailable' },
              { status: 404, headers: NO_STORE_HEADERS },
            );
      }
      const preview = await getSessionTrajectoryPreview(target);
      return NextResponse.json(preview, { headers: NO_STORE_HEADERS });
    } catch (error) {
      logger.error(
        'agent-lcars: failed to read recent transcript messages:',
        error,
      );
      return NextResponse.json(
        { error: 'Transcript storage unavailable' },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
  }

  const rawCursor = request.nextUrl.searchParams.get('cursor');
  const cursor =
    rawCursor !== null
      ? parseTranscriptCursor(rawCursor, target.agent)
      : undefined;
  if (rawCursor !== null && (!cursor || !cursor.snapshot)) {
    return NextResponse.json(
      { error: 'Invalid transcript cursor' },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
  if (cursor && cursor.snapshot !== target.snapshotId) {
    const body: TranscriptPageApiResponse = {
      events: [],
      hasMore: false,
      code: 'snapshot-changed',
      warning:
        'Transcript snapshot changed since this page loaded. Reload to view the updated archive.',
    };
    return NextResponse.json(body, {
      status: 409,
      headers: NO_STORE_HEADERS,
    });
  }

  const page = await getSessionTranscript(
    target.transcriptGcsUri,
    target.agent,
    {
      snapshotId: target.snapshotId,
      maxSingleLineBytes: target.maxSingleLineBytes,
      ...(cursor && { cursor }),
    },
  );
  if (page.storageError) {
    return NextResponse.json(
      {
        error: 'Transcript storage unavailable',
        warning:
          'Failed to load more transcript events from storage. Try again.',
      },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const body: TranscriptPageApiResponse = {
    events: page.events,
    hasMore: Boolean(page.nextCursor),
    ...(page.nextCursor && { nextCursor: page.nextCursor }),
    ...(page.warning && { warning: page.warning }),
  };
  return NextResponse.json(body, { headers: NO_STORE_HEADERS });
}
