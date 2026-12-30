import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import type {
  SessionAgent,
  SessionDoc,
  TranscriptElisionDivider,
  TranscriptPageParseState,
  TranscriptTextEvent,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import {
  elideTranscriptTimeline,
  isRenderableTranscriptAgent,
  parseTranscriptTimeline,
  parseTranscriptTimelineChunk,
} from '@agent-lcars/telemetry';
import {
  DEFAULT_TRANSCRIPT_PAGE_BYTES,
  fetchSessionTranscript,
  fetchSessionTranscriptByteRange,
  fetchSessionTranscriptTail,
  MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
  MAX_TRANSCRIPT_SINGLE_LINE_BYTES,
  OPENCODE_EXPORT_MAX_BYTES,
  sliceTranscriptByteRangeFromBuffer,
} from '@agent-lcars/telemetry/server';
import { isE2eTesting } from '@agent-lcars/util-server';

import {
  archivedSessionFiles,
  SessionFilesError,
} from './archived-session-files';
import { getE2eTranscript } from './e2e-transcript-fixtures';
import { transcriptLink, turnIndex } from './transcript-link';

/** Events returned per page when paginating a single-envelope OpenCode export. */
export const DEFAULT_OPENCODE_PAGE_EVENTS = 500;

/** Upper bound on encoded pagination cursor length accepted from query strings. */
export const MAX_TRANSCRIPT_CURSOR_CHARS = 512;

/** Maximum consecutive metadata-only chunks skipped per paginated request. */
const MAX_EMPTY_CHUNKS_PER_PAGE = 8;

export interface TranscriptPageCursor {
  v: 1;
  agent: SessionAgent;
  mode: 'bytes' | 'events';
  offset: number;
  /** Compact SHA-256 fingerprint of `(transcriptGcsUri, captureId)` binding the
   * cursor to the exact archived snapshot rendered on page 1. */
  snapshot?: string;
  state?: TranscriptPageParseState;
}

export interface SessionTranscriptResult {
  events: (TranscriptTimelineEvent | TranscriptElisionDivider)[];
  /** Opaque fingerprint of the archived snapshot rendered by this result, used
   * to remount client pagination state when Console Refresh loads a new capture. */
  snapshotId?: string;
  nextCursor?: string;
  hasMore?: boolean;
  /** True when the underlying storage read failed (as opposed to malformed
   * transcript content), allowing paginated API routes to return HTTP 503 while
   * SSR page 1 still degrades gracefully with `warning`. */
  storageError?: boolean;
  /** Set when the fetch/parse degraded rather than crashed - GCS errors
   * (missing object, network/auth failure) and partially-unparseable
   * transcripts both surface here rather than as a thrown error, so the
   * session detail page can always render its header even when the
   * transcript can't be shown (never a 500 - see the detail page's own
   * try/catch-free design, since this function absorbs the failure). */
  warning?: string;
  /** The last messages of the whole archive, when the caller asked for them
   * and this read parsed all of it (`GetSessionTranscriptOptions.latest`). */
  latest?: SessionTrajectoryPreview['messages'];
}

export interface TranscriptPageApiResponse {
  events: (TranscriptTimelineEvent | TranscriptElisionDivider)[];
  hasMore: boolean;
  nextCursor?: string;
  warning?: string;
  code?: 'snapshot-changed';
}

export type ResolvedSessionTranscriptTarget =
  | {
      status: 'eligible';
      transcriptGcsUri: string;
      agent: SessionAgent;
      snapshotId: string;
      maxSingleLineBytes: number;
    }
  | { status: 'expired'; warning: string }
  | { status: 'revoked'; warning: string }
  | { status: 'ineligible' };

/**
 * Computes an opaque 132-bit SHA-256 base64url digest identifying a specific
 * archived transcript object and CLI capture token without exposing raw GCS
 * bucket/object paths in client cursors.
 */
export function computeTranscriptSnapshotId(
  transcriptGcsUri: string,
  captureId?: string,
): string {
  return createHash('sha256')
    .update(transcriptGcsUri)
    .update('\0')
    .update(captureId ?? '')
    .digest('base64url')
    .slice(0, 22);
}

/** What the session archive holds for this session, or `undefined` when it
 * never held anything that can be shown. */
function archivedTarget(
  doc: SessionDoc,
  nowMs: number,
): ResolvedSessionTranscriptTarget | undefined {
  const archive = doc.transcriptArchive;
  if (!archive) return undefined;
  if (archive.status === 'deleted')
    return { status: 'revoked', warning: 'The transcript was deleted.' };
  if (Date.parse(archive.expiresAt) <= nowMs)
    return {
      status: 'expired',
      warning: 'Transcript unavailable (archive retention expired).',
    };
  if (!isRenderableTranscriptAgent(doc.agent)) return undefined;
  try {
    const { mainFile } = archivedSessionFiles(doc.sessionId, doc);
    return {
      status: 'eligible',
      transcriptGcsUri: mainFile,
      agent: doc.agent,
      // A session that goes on replaces the file at the same address.
      snapshotId: computeTranscriptSnapshotId(mainFile, archive.uploadedAt),
      maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
    };
  } catch (error) {
    if (error instanceof SessionFilesError) return undefined;
    throw error;
  }
}

/**
 * Shared eligibility and consent gate enforced identically by SSR page 1
 * (`getSessionDetail`) and every paginated `/api/sessions/[id]/transcript` read.
 * A local session's shared copy comes before the session archive's.
 */
export function resolveSessionTranscriptTarget(
  doc: SessionDoc,
  nowMs: number = Date.now(),
): ResolvedSessionTranscriptTarget {
  const archived = archivedTarget(doc, nowMs);
  if (
    doc.source === 'issue-agent' &&
    archived &&
    (archived.status !== 'eligible' || !doc.transcriptGcsUri)
  )
    return archived;
  const target = reportedTarget(doc, nowMs);
  return target.status === 'eligible' ? target : (archived ?? target);
}

/** Whether a local session's shared copy is the one shown. */
export function showsSharedCopy(
  doc: SessionDoc,
  nowMs: number = Date.now(),
): boolean {
  return (
    doc.source === 'cli' && reportedTarget(doc, nowMs).status === 'eligible'
  );
}

/** The transcript the session's own fields name: a shared copy, or a runner's. */
function reportedTarget(
  doc: SessionDoc,
  nowMs: number,
): ResolvedSessionTranscriptTarget {
  if (doc.source === 'cli') {
    const cliArchive = doc.cliTranscriptArchive;
    if (cliArchive?.status === 'available') {
      const unexpired = Boolean(
        cliArchive.expiresAt && Date.parse(cliArchive.expiresAt) > nowMs,
      );
      if (!unexpired) {
        return {
          status: 'expired',
          warning: 'Transcript unavailable (archive retention expired).',
        };
      }
      if (doc.transcriptGcsUri && doc.renderable) {
        return {
          status: 'eligible',
          transcriptGcsUri: doc.transcriptGcsUri,
          agent: doc.agent,
          snapshotId: computeTranscriptSnapshotId(
            doc.transcriptGcsUri,
            cliArchive.captureId,
          ),
          maxSingleLineBytes: MAX_TRANSCRIPT_SINGLE_LINE_BYTES,
        };
      }
      return { status: 'ineligible' };
    }
    if (cliArchive?.status === 'expired') {
      return {
        status: 'revoked',
        warning: 'Transcript unavailable (archive retention expired).',
      };
    }
    return { status: 'ineligible' };
  }

  const openCodeExport =
    doc.transcriptGcsUri && doc.agent === 'opencode'
      ? doc.resumeGcsUri
      : undefined;
  if (doc.transcriptGcsUri && (doc.renderable || openCodeExport)) {
    const resolvedUri = openCodeExport ?? doc.transcriptGcsUri;
    return {
      status: 'eligible',
      transcriptGcsUri: resolvedUri,
      agent: doc.agent,
      snapshotId: computeTranscriptSnapshotId(resolvedUri),
      maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
    };
  }
  return { status: 'ineligible' };
}

const TRAJECTORY_TAIL_BYTES = 1024 * 1024;
const TRAJECTORY_MESSAGE_LIMIT = 5;
const TRAJECTORY_MESSAGE_CHARS = 1200;

export interface SessionTrajectoryPreview {
  messages: (Pick<TranscriptTextEvent, 'role' | 'text'> & { anchor: string })[];
}

// direct-runner.sh wraps a resumed human reply with a dispatch protocol.
// Only the bounded Inbox preview changes. Sessions keep the complete record.
function previewText({ role, text }: TranscriptTextEvent) {
  if (role !== 'user') return text;
  if (
    /^(?:Work the routed anchor|Review the routed pull request) in the JSON brief at \$AGENT_DISPATCH_CONTEXT\.\nRead AGENTS\.md,/.test(
      text,
    )
  )
    return '';
  const header = /^A human replied on [^\n]+ \([^\n]+\):\n\n/.exec(text);
  const boundary = text.lastIndexOf(
    '\n\nThis continues the same work item. The brief at $AGENT_DISPATCH_CONTEXT\n',
  );
  if (!header || boundary <= header[0].length) return text;
  return text.slice(header[0].length, boundary);
}

type EligibleTarget = Extract<
  ResolvedSessionTranscriptTarget,
  { status: 'eligible' }
>;

async function readPreviewWindow(target: EligibleTarget) {
  const { agent, transcriptGcsUri } = target;
  const fixture = isE2eTesting()
    ? getE2eTranscript(transcriptGcsUri)
    : undefined;
  let raw: string;
  if (agent === 'opencode') {
    raw =
      fixture ??
      (await fetchSessionTranscript(
        transcriptGcsUri,
        OPENCODE_EXPORT_MAX_BYTES,
      ));
  } else {
    // The extra byte distinguishes a truncated window from an exact fit.
    const readBytes = TRAJECTORY_TAIL_BYTES + 1;
    const tail =
      fixture === undefined
        ? await fetchSessionTranscriptTail(transcriptGcsUri, readBytes)
        : Buffer.from(fixture).subarray(-readBytes);
    if (tail.length > TRAJECTORY_TAIL_BYTES) {
      const firstNewline = tail.indexOf(10);
      raw = firstNewline === -1 ? '' : tail.toString('utf8', firstNewline + 1);
    } else {
      raw = tail.toString('utf8');
    }
  }
  return parseTranscriptTimeline(raw, agent);
}

export type TurnContext = {
  events: TranscriptTimelineEvent[];
  index: number;
  warning?: string;
};

export async function getSessionTurnContext(
  target: EligibleTarget,
  fromEnd: number,
): Promise<TurnContext | undefined> {
  const { events, hadUnparseableLines } = await readPreviewWindow(target);
  const index = turnIndex(events, fromEnd);
  if (index < 0) return;
  const radius = 12;
  const start = Math.max(0, index - radius);
  return {
    events: events.slice(start, index + radius + 1),
    index: index - start,
    ...(hadUnparseableLines && {
      warning: 'Some transcript lines could not be parsed and were skipped.',
    }),
  };
}

/** The last messages among parsed events, each bound to `snapshotId`. */
async function trajectoryPreview(
  events: readonly TranscriptTimelineEvent[],
  snapshotId: string,
): Promise<SessionTrajectoryPreview> {
  const messages: SessionTrajectoryPreview['messages'] = [];
  let fromEnd = 0;
  for (
    let i = events.length - 1;
    i >= 0 && messages.length < TRAJECTORY_MESSAGE_LIMIT;
    i--
  ) {
    const event = events[i];
    if (event.kind !== 'text') continue;
    fromEnd++;
    const text = previewText(event);
    if (!text.trim()) continue;
    messages.unshift({
      role: event.role,
      anchor: await transcriptLink(snapshotId, fromEnd, event),
      text:
        text.length > TRAJECTORY_MESSAGE_CHARS
          ? text.slice(0, TRAJECTORY_MESSAGE_CHARS).trimEnd() + '…'
          : text,
    });
  }
  return { messages };
}

export async function getSessionTrajectoryPreview(
  target: EligibleTarget,
): Promise<SessionTrajectoryPreview> {
  const { events } = await readPreviewWindow(target);
  return trajectoryPreview(events, target.snapshotId);
}

export function encodeTranscriptCursor(cursor: TranscriptPageCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function isValidParseState(value: unknown): value is TranscriptPageParseState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key !== 'inSidechain' &&
      key !== 'sidechainContributedEvents' &&
      key !== 'pendingCodexTurnHash'
    ) {
      return false;
    }
  }
  if (
    record['inSidechain'] !== undefined &&
    typeof record['inSidechain'] !== 'boolean'
  ) {
    return false;
  }
  if (
    record['sidechainContributedEvents'] !== undefined &&
    typeof record['sidechainContributedEvents'] !== 'boolean'
  ) {
    return false;
  }
  if (
    record['pendingCodexTurnHash'] !== undefined &&
    (typeof record['pendingCodexTurnHash'] !== 'string' ||
      record['pendingCodexTurnHash'].length === 0 ||
      record['pendingCodexTurnHash'].length > 128)
  ) {
    return false;
  }
  return true;
}

export function parseTranscriptCursor(
  raw: string,
  expectedAgent: SessionAgent,
): TranscriptPageCursor | undefined {
  if (
    !raw ||
    raw.length > MAX_TRANSCRIPT_CURSOR_CHARS ||
    !/^[A-Za-z0-9_-]+$/u.test(raw)
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const expectedMode = expectedAgent === 'opencode' ? 'events' : 'bytes';
  if (
    record['v'] !== 1 ||
    record['agent'] !== expectedAgent ||
    record['mode'] !== expectedMode ||
    typeof record['offset'] !== 'number' ||
    !Number.isSafeInteger(record['offset']) ||
    record['offset'] <= 0
  ) {
    return undefined;
  }
  if (
    record['snapshot'] !== undefined &&
    (typeof record['snapshot'] !== 'string' ||
      record['snapshot'].length === 0 ||
      record['snapshot'].length > 64)
  ) {
    return undefined;
  }
  if (record['state'] !== undefined && !isValidParseState(record['state'])) {
    return undefined;
  }
  return {
    v: 1,
    agent: expectedAgent,
    mode: expectedMode,
    offset: record['offset'],
    ...(record['snapshot'] !== undefined && {
      snapshot: record['snapshot'],
    }),
    ...(record['state'] !== undefined && {
      state: record['state'],
    }),
  };
}

export interface GetSessionTranscriptOptions {
  cursor?: TranscriptPageCursor;
  snapshotId?: string;
  pageBytes?: number;
  pageEvents?: number;
  maxSingleLineBytes?: number;
  /** Also return the archive's last messages when this read parses the
   * whole archive anyway: the first page of an OpenCode export. The session
   * page's Latest section then needs no second read of the export. */
  latest?: boolean;
}

function transcriptStorageFailure(
  error: unknown,
  snapshotId?: string,
): SessionTranscriptResult {
  logger.error(
    'agent-lcars: failed to fetch session transcript from storage:',
    error,
  );
  return {
    events: [],
    ...(snapshotId && { snapshotId }),
    storageError: true,
    warning:
      'Transcript unavailable or expired (failed to fetch from storage).',
  };
}

async function getOpenCodeTranscriptPage(
  transcriptGcsUri: string,
  options?: GetSessionTranscriptOptions,
): Promise<SessionTranscriptResult> {
  let raw: string;
  try {
    raw =
      (isE2eTesting() ? getE2eTranscript(transcriptGcsUri) : undefined) ??
      (await fetchSessionTranscript(
        transcriptGcsUri,
        OPENCODE_EXPORT_MAX_BYTES,
      ));
  } catch (error) {
    return transcriptStorageFailure(error, options?.snapshotId);
  }

  const { events, hadUnparseableLines } = parseTranscriptTimeline(
    raw,
    'opencode',
  );
  const pageEvents = options?.pageEvents ?? DEFAULT_OPENCODE_PAGE_EVENTS;
  const offset = options?.cursor?.mode === 'events' ? options.cursor.offset : 0;
  const snapshotId =
    options?.snapshotId ??
    options?.cursor?.snapshot ??
    computeTranscriptSnapshotId(transcriptGcsUri);
  const slice = events.slice(offset, offset + pageEvents);
  const hasMore = offset + slice.length < events.length;
  const nextCursor = hasMore
    ? encodeTranscriptCursor({
        v: 1,
        agent: 'opencode',
        mode: 'events',
        offset: offset + slice.length,
        snapshot: snapshotId,
      })
    : undefined;

  const renderedEvents =
    offset === 0 && !hasMore ? elideTranscriptTimeline(slice) : slice;

  return {
    events: renderedEvents,
    ...(options?.snapshotId && { snapshotId: options.snapshotId }),
    ...(nextCursor && { nextCursor, hasMore: true }),
    ...(options?.latest &&
      offset === 0 && {
        latest: (await trajectoryPreview(events, snapshotId)).messages,
      }),
    ...(hadUnparseableLines &&
      (offset === 0 || events.length === 0) && {
        warning:
          events.length === 0
            ? 'Transcript archive is malformed and could not be parsed.'
            : 'Some transcript lines could not be parsed and were skipped.',
      }),
  };
}

/**
 * Fetches and parses a page of a session's archived transcript for the
 * detail page's timeline section or `/api/sessions/[id]/transcript`. Every
 * failure mode - a malformed/expired `gs://` URI, the object missing from the
 * bucket, a network/auth error, or a transcript with some unparseable lines -
 * degrades to a warning rather than throwing, matching every other read path
 * in this app (cli-sessions.ts/runner-sessions.ts/session-archive.ts).
 */
export async function getSessionTranscript(
  transcriptGcsUri: string,
  agent: SessionAgent = 'claude-code',
  options?: GetSessionTranscriptOptions,
): Promise<SessionTranscriptResult> {
  if (agent === 'opencode') {
    return getOpenCodeTranscriptPage(transcriptGcsUri, options);
  }

  const pageBytes = options?.pageBytes ?? DEFAULT_TRANSCRIPT_PAGE_BYTES;
  const maxSingleLineBytes =
    options?.maxSingleLineBytes ?? MAX_RUNNER_TRANSCRIPT_LINE_BYTES;
  const snapshotId =
    options?.snapshotId ??
    options?.cursor?.snapshot ??
    computeTranscriptSnapshotId(transcriptGcsUri);
  let currentOffset =
    options?.cursor?.mode === 'bytes' ? options.cursor.offset : 0;
  let currentState =
    options?.cursor?.mode === 'bytes' ? options.cursor.state : undefined;

  const accumulatedEvents: TranscriptTimelineEvent[] = [];
  let hadUnparseableLines = false;
  let reachedEof = false;

  let e2eBuffer: Buffer | undefined;
  try {
    const e2eFixture = isE2eTesting()
      ? getE2eTranscript(transcriptGcsUri)
      : undefined;
    e2eBuffer =
      e2eFixture !== undefined ? Buffer.from(e2eFixture, 'utf8') : undefined;
  } catch (error) {
    return transcriptStorageFailure(error, options?.snapshotId);
  }

  for (let step = 0; step < MAX_EMPTY_CHUNKS_PER_PAGE; step += 1) {
    let range: Awaited<ReturnType<typeof fetchSessionTranscriptByteRange>>;
    try {
      range =
        e2eBuffer !== undefined
          ? await sliceTranscriptByteRangeFromBuffer(e2eBuffer, {
              startOffset: currentOffset,
              maxBytes: pageBytes,
              maxSingleLineBytes,
            })
          : await fetchSessionTranscriptByteRange(transcriptGcsUri, {
              startOffset: currentOffset,
              maxBytes: pageBytes,
              maxSingleLineBytes,
            });
    } catch (error) {
      return transcriptStorageFailure(error, options?.snapshotId);
    }

    if (range.skippedOversizedLine) {
      hadUnparseableLines = true;
      currentOffset = range.skippedOversizedLine.nextOffset;
      if (range.eof) {
        reachedEof = true;
        break;
      }
      continue;
    }

    const parsed = parseTranscriptTimelineChunk(range.chunk, {
      startOffset: currentOffset,
      eof: range.eof,
      agent,
      initialState: currentState,
    });

    if (parsed.hadUnparseableLines) {
      hadUnparseableLines = true;
    }

    const stalled = !range.eof && parsed.nextOffset <= currentOffset;
    currentOffset = parsed.nextOffset;
    currentState = parsed.nextState;
    // Loop rather than `push(...parsed.events)` so a single record emitting
    // >100k events cannot overflow V8's function-argument stack limit.
    for (let i = 0; i < parsed.events.length; i += 1) {
      accumulatedEvents.push(parsed.events[i]);
    }

    if (range.eof) {
      reachedEof = true;
      break;
    }
    if (accumulatedEvents.length > 0 || stalled) {
      if (stalled) {
        reachedEof = true;
        hadUnparseableLines = true;
      }
      break;
    }
  }

  const isFirstPage = !options?.cursor;
  const hasMore = !reachedEof;
  const hasCarryState = Boolean(
    currentState &&
    (currentState.inSidechain ||
      currentState.sidechainContributedEvents ||
      currentState.pendingCodexTurnHash),
  );
  const nextCursor = hasMore
    ? encodeTranscriptCursor({
        v: 1,
        agent,
        mode: 'bytes',
        offset: currentOffset,
        snapshot: snapshotId,
        ...(hasCarryState && { state: currentState }),
      })
    : undefined;

  const renderedEvents =
    isFirstPage && !hasMore
      ? elideTranscriptTimeline(accumulatedEvents)
      : accumulatedEvents;

  return {
    events: renderedEvents,
    ...(options?.snapshotId && { snapshotId: options.snapshotId }),
    ...(nextCursor && { nextCursor, hasMore: true }),
    ...(hadUnparseableLines && {
      warning: 'Some transcript lines could not be parsed and were skipped.',
    }),
  };
}
