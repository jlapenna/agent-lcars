import type { Readable } from 'node:stream';

import { assertNotBrowser } from '@agent-lcars/util';
import { getProjectId } from '@agent-lcars/util-server';
import { type File, Storage } from '@google-cloud/storage';

import { isArchivedFileOf } from '../lib/archived-file';
import {
  CLI_TRANSCRIPT_SAFETY_MAX_BYTES,
  MAX_TRANSCRIPT_LINE_BYTES,
} from '../lib/cli-transcript-archive';
import { sessionArchiveBucketName } from '../lib/transcript-archive';
import { isSafeIdentifier } from '../lib/unknown-value';

assertNotBrowser();

/** Default byte window (512 KiB) read per paginated JSONL transcript request. */
export const DEFAULT_TRANSCRIPT_PAGE_BYTES = 512 * 1024;

/** Maximum payload bytes buffered to complete a single CLI JSONL line (32 MiB,
 * shared with the CLI archive validator so every accepted CLI record can be read). */
export const MAX_TRANSCRIPT_SINGLE_LINE_BYTES = MAX_TRANSCRIPT_LINE_BYTES;

/** Maximum payload bytes buffered to complete a single runner (`issue-agent`)
 * JSONL line (128 MiB), preserving existing runner archives whose raw tool
 * outputs exceed the CLI's 32 MiB per-line upload cap. */
export const MAX_RUNNER_TRANSCRIPT_LINE_BYTES = 128 * 1024 * 1024;

/** Maximum continuation range-read chunk size (8 MiB) when extending past a
 * window that contained no newline delimiter. */
const MAX_CONTINUATION_READ_BYTES = 8 * 1024 * 1024;

/** Maximum bytes read for single-envelope OpenCode export JSON transcripts
 * (matches the runner capture side's 32 MiB RLIMIT_FSIZE bound). */
export const OPENCODE_EXPORT_MAX_BYTES = 32 * 1024 * 1024;

const DELETE_CONCURRENCY = 20;

const MAX_OVERSIZED_LINE_SCAN_BYTES = CLI_TRANSCRIPT_SAFETY_MAX_BYTES;

/**
 * Naming convention documented (not just used) here: see
 * infra/terraform/main.tf's `google_storage_bucket.transcripts` — provisioned
 * as `<projectId>-session-transcripts` (currently
 * `agent-lcars-session-transcripts`; both watched repos' runners write into
 * this one shared project — see issue #24 and
 * apps/telemetry-watcher/src/lib/config.ts's `transcriptsBucket`). Exported
 * so callers never need a bucket name literal of their own;
 * {@link fetchSessionTranscript} itself trusts the bucket embedded in each
 * doc's own `transcriptGcsUri` (the one piece of data actually written by
 * the shipper), not this derivation — this function exists for
 * documentation/verification, not as the operative source of the bucket
 * used per-fetch.
 */
export function getAgentSessionTranscriptsBucketName(): string {
  return `${getProjectId()}-session-transcripts`;
}

let cachedStorage: Storage | undefined;

/**
 * Direct `@google-cloud/storage` client, ambient Application Default
 * Credentials only — unlike `firestore-client.ts`'s Firestore reader, no
 * impersonation is needed here: the console's own runtime identity
 * (firebase-app-hosting-compute) is granted `roles/storage.objectViewer`
 * directly on the transcripts bucket (see agent-telemetry.yaml's storage
 * section), since transcripts are read with the console's own identity, not
 * a scoped reader SA. Uses the direct SDK client for GCS rather than pulling
 * in `firebase-admin/storage` (which would require initializing a
 * firebase-admin App this app has never needed for anything else).
 */
function getTranscriptStorageClient(): Storage {
  if (!cachedStorage) {
    cachedStorage = new Storage({ projectId: getProjectId() });
  }
  return cachedStorage;
}

interface ParsedGcsUri {
  bucket: string;
  object: string;
}

function parseGcsUri(uri: string): ParsedGcsUri | undefined {
  const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match) {
    return undefined;
  }
  return { bucket: match[1], object: match[2] };
}

/** An entry names its own transcript's address, and any host can write one, so
 * only the two transcript buckets are ever read. */
function transcriptFile(uri: string): File {
  const parsed = parseGcsUri(uri);
  if (!parsed) throw new Error(`Malformed transcript GCS URI: ${uri}`);
  if (
    parsed.bucket !== getAgentSessionTranscriptsBucketName() &&
    parsed.bucket !== sessionArchiveBucketName(getProjectId())
  )
    throw new Error('Transcript address is not in a transcript bucket');
  return getTranscriptStorageClient().bucket(parsed.bucket).file(parsed.object);
}

function isRangeNotSatisfiableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  if (
    record.code === 416 ||
    record.status === 416 ||
    record.statusCode === 416
  ) {
    return true;
  }
  return (
    typeof record.message === 'string' &&
    /range not satisfiable|\b416\b/iu.test(record.message)
  );
}

export interface FetchTranscriptByteRangeOptions {
  startOffset: number;
  maxBytes?: number;
  /** Maximum payload bytes per line (excluding `\n` or `\r\n` delimiter). */
  maxSingleLineBytes?: number;
}

export interface FetchedTranscriptByteRange {
  chunk: Buffer;
  eof: boolean;
  /** Present when a single line's payload exceeded `maxSingleLineBytes` and
   * was scanned past without buffering so pagination never stalls or OOMs. */
  skippedOversizedLine?: {
    nextOffset: number;
  };
}

async function readBoundedRange(
  readSlice: (start: number, endInclusive: number) => Promise<Buffer>,
  options: FetchTranscriptByteRangeOptions,
): Promise<FetchedTranscriptByteRange> {
  const startOffset = options.startOffset;
  const maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_PAGE_BYTES;
  const maxSingleLineBytes =
    options.maxSingleLineBytes ?? MAX_TRANSCRIPT_SINGLE_LINE_BYTES;

  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || maxBytes <= 0) {
    throw new Error('Invalid transcript byte range');
  }

  // Reserve +2 bytes beyond maxSingleLineBytes so a line at the exact payload
  // ceiling followed by `\n` (+1) or `\r\n` (+2) includes its delimiter.
  const maxBufferBytes = maxSingleLineBytes + 2;
  const chunks: Buffer[] = [];
  let currentOffset = startOffset;
  let bufferedBytes = 0;
  let eof = false;
  let desiredWindowBytes = maxBytes;

  while (bufferedBytes < maxBufferBytes) {
    const stepBytes = Math.min(
      desiredWindowBytes,
      maxBufferBytes - bufferedBytes,
    );
    // Request stepBytes + 1 (`[currentOffset, currentOffset + stepBytes]`) so
    // receiving <= stepBytes proves EOF without a separate GCS metadata RPC.
    const raw = await readSlice(currentOffset, currentOffset + stepBytes);
    if (raw.length <= stepBytes) {
      eof = true;
      if (raw.length > 0) {
        chunks.push(raw);
      }
      break;
    }

    const window = raw.subarray(0, stepBytes);
    chunks.push(window);
    bufferedBytes += window.length;
    currentOffset += window.length;

    if (window.includes(0x0a)) {
      break;
    }

    // Grow continuation range reads (e.g. 512 KiB -> 4 MiB -> 8 MiB) so
    // multi-MiB tool-result lines complete in a few RPCs instead of dozens.
    desiredWindowBytes = Math.min(
      MAX_CONTINUATION_READ_BYTES,
      desiredWindowBytes * 8,
    );
  }

  const combined =
    chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]
        : Buffer.concat(chunks);
  chunks.length = 0;

  const firstNewline = combined.indexOf(0x0a);
  if (firstNewline !== -1) {
    const payloadLength =
      firstNewline > 0 && combined[firstNewline - 1] === 0x0d
        ? firstNewline - 1
        : firstNewline;
    if (payloadLength <= maxSingleLineBytes) {
      if (combined.length > maxBytes && firstNewline + 1 > maxBytes) {
        return {
          chunk: combined.subarray(0, firstNewline + 1),
          eof: eof && firstNewline + 1 === combined.length,
        };
      }
      return { chunk: combined, eof };
    }
    const nextOffset = startOffset + firstNewline + 1;
    const eofAtNewline = eof && firstNewline + 1 === combined.length;
    return {
      chunk: Buffer.alloc(0),
      eof: eofAtNewline,
      skippedOversizedLine: { nextOffset },
    };
  }

  if (eof) {
    if (combined.length <= maxSingleLineBytes) {
      return { chunk: combined, eof: true };
    }
    return {
      chunk: Buffer.alloc(0),
      eof: true,
      skippedOversizedLine: { nextOffset: startOffset + combined.length },
    };
  }

  // Single newline-free line exceeded maxSingleLineBytes: release buffered
  // bytes and scan forward in bounded windows to find the terminating newline.
  const scanCeiling = Math.max(
    MAX_OVERSIZED_LINE_SCAN_BYTES,
    maxSingleLineBytes * 2,
  );
  let scannedPastCap = 0;
  let scanWindowBytes = Math.min(MAX_CONTINUATION_READ_BYTES, maxBytes * 8);
  while (scannedPastCap < scanCeiling) {
    const stepBytes = Math.min(scanWindowBytes, scanCeiling - scannedPastCap);
    const raw = await readSlice(currentOffset, currentOffset + stepBytes);
    const hitEof = raw.length <= stepBytes;
    const window = hitEof ? raw : raw.subarray(0, stepBytes);
    const nl = window.indexOf(0x0a);
    if (nl !== -1) {
      const nextOffset = currentOffset + nl + 1;
      const eofAtNewline = hitEof && nl + 1 === window.length;
      return {
        chunk: Buffer.alloc(0),
        eof: eofAtNewline,
        skippedOversizedLine: { nextOffset },
      };
    }
    currentOffset += window.length;
    scannedPastCap += window.length;
    scanWindowBytes = Math.min(
      MAX_CONTINUATION_READ_BYTES,
      scanWindowBytes * 2,
    );
    if (hitEof) {
      return {
        chunk: Buffer.alloc(0),
        eof: true,
        skippedOversizedLine: { nextOffset: currentOffset },
      };
    }
  }

  throw new Error('Transcript line exceeds maximum scan limit');
}

/**
 * Pure in-memory counterpart to {@link fetchSessionTranscriptByteRange} used by
 * hermetic E2E fixtures so E2E and unit tests exercise identical byte-range
 * slicing, newline extension, and oversized-line skipping behavior.
 */
export async function sliceTranscriptByteRangeFromBuffer(
  source: Buffer,
  options: FetchTranscriptByteRangeOptions,
): Promise<FetchedTranscriptByteRange> {
  return readBoundedRange(async (start, endInclusive) => {
    if (start >= source.length) {
      return Buffer.alloc(0);
    }
    return source.subarray(start, Math.min(source.length, endInclusive + 1));
  }, options);
}

/**
 * Reads a bounded byte range from a session's archived transcript in GCS.
 * Extends across `maxBytes` windows up to `maxSingleLineBytes` payload bytes
 * if a single JSONL line exceeds `maxBytes`, and handles HTTP 416 (empty object
 * or offset at/past EOF) cleanly as `{ chunk: empty, eof: true }`.
 */
export async function fetchSessionTranscriptByteRange(
  gcsUri: string,
  options: FetchTranscriptByteRangeOptions,
): Promise<FetchedTranscriptByteRange> {
  const file = transcriptFile(gcsUri);

  return readBoundedRange(async (start, endInclusive) => {
    const maxExpected = endInclusive - start + 1;
    const stream = file.createReadStream({
      start,
      end: endInclusive,
      decompress: false,
    });
    const parts: Buffer[] = [];
    let total = 0;
    try {
      for await (const piece of stream) {
        const bytes = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
        parts.push(bytes);
        total += bytes.length;
        if (total >= maxExpected) {
          break;
        }
      }
      const combined = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      return combined.length > maxExpected
        ? combined.subarray(0, maxExpected)
        : combined;
    } catch (error) {
      if (isRangeNotSatisfiableError(error)) {
        return Buffer.alloc(0);
      }
      throw error;
    } finally {
      stream.destroy();
    }
  }, options);
}

/** Reads a bounded suffix of a plain JSONL archive. */
export async function fetchSessionTranscriptTail(
  gcsUri: string,
  maxBytes: number,
): Promise<Buffer> {
  const stream = transcriptFile(gcsUri).createReadStream({
    end: -maxBytes,
    decompress: false,
  });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes)
        throw new Error('Transcript suffix exceeds size limit');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (isRangeNotSatisfiableError(error)) return Buffer.alloc(0);
    throw error;
  } finally {
    stream.destroy();
  }
}

/**
 * Downloads and decodes a session's archived transcript from GCS, given the
 * `gs://` URI stored on its `SessionDoc.transcriptGcsUri`. `maxBytes` bounds
 * whole-envelope reads (such as OpenCode `*.export.json`) without buffering
 * arbitrary object sizes.
 *
 * Throws on any failure (malformed URI, object not found, network/auth
 * error) — callers (the console's session detail page) are expected to
 * catch and fail soft to a warning banner rather than a 500, matching every
 * other degraded-read path in this app (see cli-sessions.ts/
 * runner-sessions.ts).
 */
export async function fetchSessionTranscript(
  gcsUri: string,
  maxBytes?: number,
): Promise<string> {
  const file = transcriptFile(gcsUri);
  if (maxBytes !== undefined) {
    const stream = file.createReadStream();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of stream) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > maxBytes) throw new Error('Transcript exceeds size limit');
        chunks.push(bytes);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      stream.destroy();
    }
  }
  const [contents] = await file.download();
  return contents.toString('utf-8');
}

export interface StoredFile {
  /** `gs://` address. */
  uri: string;
  bytes: number;
  contentType: string;
}

/** Every file below an archive folder's address, which ends in `/`. */
export async function listTranscriptFolder(
  folderUri: string,
): Promise<StoredFile[]> {
  const { bucket, name: prefix } = transcriptFile(folderUri);
  const [files] = await bucket.getFiles({ prefix });
  return files.map((file) => storedFile(file));
}

const storedFile = ({ bucket, name, metadata }: File): StoredFile => ({
  uri: `gs://${bucket.name}/${name}`,
  bytes: Number(metadata.size ?? 0),
  contentType: metadata.contentType ?? 'application/octet-stream',
});

/** One stored file and its contents, or `undefined` when it is not there. */
export async function openTranscriptFile(uri: string): Promise<
  | (StoredFile & {
      /** Changes whenever the file is replaced. */
      version: string;
      /** Both ends are included. */
      open: (range?: { start: number; end: number }) => Readable;
    })
  | undefined
> {
  const file = transcriptFile(uri);
  try {
    await file.getMetadata();
  } catch (error) {
    if ((error as { code?: unknown }).code === 404) return undefined;
    throw error;
  }
  const { generation } = file.metadata;
  return {
    ...storedFile(file),
    version: String(generation),
    open: (range) =>
      file.bucket
        .file(file.name, { generation })
        .createReadStream({ ...range }),
  };
}

/** Deletes every archived file of a session and its Claude Code subagents,
 * wherever a host or a run stored it. Returns how many there were. */
export async function deleteArchivedSession(
  sessionId: string,
): Promise<number> {
  // An identifier holds no glob characters.
  if (!isSafeIdentifier(sessionId)) return 0;
  const owner = sessionId.split('--subagent--')[0];
  const bucket = getTranscriptStorageClient().bucket(
    sessionArchiveBucketName(getProjectId()),
  );
  const found = new Map<string, File>();
  // Wider than needed; the exact match is below.
  for (const matchGlob of [
    `runs/**/${owner}*`,
    `runs/**/${owner}*/**`,
    `hosts/*/*/${owner}*/**`,
  ]) {
    const [files] = await bucket.getFiles({ matchGlob });
    for (const file of files)
      if (isArchivedFileOf(sessionId, file.name)) found.set(file.name, file);
  }
  const files = [...found.values()];
  for (let start = 0; start < files.length; start += DELETE_CONCURRENCY)
    await Promise.all(
      files
        .slice(start, start + DELETE_CONCURRENCY)
        .map((file) => file.delete({ ignoreNotFound: true })),
    );
  return files.length;
}

/** @internal Reset the cached client for testing only. */
export function _resetTranscriptStoreForTesting(): void {
  cachedStorage = undefined;
}
