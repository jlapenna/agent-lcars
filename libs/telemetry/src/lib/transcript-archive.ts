import { asRecord } from './unknown-value';

/** The bucket deletes a file this long after its custom time (see
 * `google_storage_bucket.session_archive` in infra/terraform/main.tf). */
export const TRANSCRIPT_ARCHIVE_RETENTION_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The transcript a session entry keeps in the session archive bucket. The
 * folder's files are not listed here, because there can be many. */
export interface AvailableTranscriptArchive {
  status: 'available';
  /** `gs://` address of the main transcript file. */
  mainFile: string;
  /** `gs://` address, ending in `/`, that holds the session's other files. */
  folder: string;
  /** Total size stored. */
  bytes: number;
  /** The main file's size before secrets were removed. */
  sourceBytes: number;
  uploadedAt: string;
  expiresAt: string;
}

export type TranscriptArchive =
  AvailableTranscriptArchive | { status: 'deleted' };

export function sessionArchiveBucketName(projectId: string): string {
  return `${projectId}-session-archive`;
}

/** The time a transcript's 90 days count from: the session's last activity,
 * or `now` when that is missing, unreadable or in the future. */
export function transcriptArchiveTime(
  lastActivityAt: string | undefined,
  now: Date,
): Date {
  const time = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
  return Number.isFinite(time) && time <= now.getTime() ? new Date(time) : now;
}

export function transcriptArchiveExpiry(archiveTime: Date): string {
  return new Date(
    archiveTime.getTime() + TRANSCRIPT_ARCHIVE_RETENTION_DAYS * DAY_MS,
  ).toISOString();
}

/** Whether a reader that needs the file for a while can no longer rely on it:
 * it was deleted, or expires within a day. */
export function isTranscriptArchiveEnding(
  archive: TranscriptArchive,
  now: Date,
): boolean {
  return (
    archive.status === 'deleted' ||
    Date.parse(archive.expiresAt) - DAY_MS <= now.getTime()
  );
}

const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const isTime = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));
const isAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^gs:\/\/[^/]+\/.+$/u.test(value);

/** The stored field, or `undefined` when it is malformed. */
export function parseTranscriptArchive(
  value: unknown,
): TranscriptArchive | undefined {
  const record = asRecord(value);
  if (record?.['status'] === 'deleted') return { status: 'deleted' };
  if (record?.['status'] !== 'available') return undefined;
  const { mainFile, folder, bytes, sourceBytes, uploadedAt, expiresAt } =
    record;
  if (
    !isAddress(mainFile) ||
    !isAddress(folder) ||
    !isSize(bytes) ||
    !isSize(sourceBytes) ||
    !isTime(uploadedAt) ||
    !isTime(expiresAt)
  ) {
    return undefined;
  }
  return {
    status: 'available',
    mainFile,
    folder,
    bytes,
    sourceBytes,
    uploadedAt,
    expiresAt,
  };
}
