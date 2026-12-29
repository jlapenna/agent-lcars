import 'server-only';

import { Readable } from 'node:stream';

import { logger } from '@agent-lcars/logging';
import {
  type AvailableTranscriptArchive,
  parseArchiveName,
  parseClaudeSubagentPath,
  sessionArchiveBucketName,
} from '@agent-lcars/telemetry';
import {
  deleteArchivedSession,
  listTranscriptFolder,
  openTranscriptFile,
} from '@agent-lcars/telemetry/server';
import { getProjectId } from '@agent-lcars/util-server';

import { readSessionDoc } from './work-sessions';

/** The session has no archived files to read. */
export class SessionFilesError extends Error {
  constructor(readonly deleted: boolean) {
    super(deleted ? 'The transcript was deleted' : 'No archived files');
  }
}

const baseName = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);

interface SessionFolder extends Pick<
  AvailableTranscriptArchive,
  'folder' | 'mainFile' | 'expiresAt'
> {
  mainName: string;
  /** False for a subagent stored with its parent. */
  ownsFolder: boolean;
  /** The resumable copy a runner stores beside the transcript. */
  resumeFile?: string;
}

/** Where a session's files are. Any host can write an entry, so its addresses
 * count only if they have the exact form the archive's writers use for this
 * very session (libs/telemetry/README.md). */
async function sessionFolder(sessionId: string): Promise<SessionFolder> {
  const session = await readSessionDoc(sessionId);
  const archive = session?.transcriptArchive;
  if (archive?.status !== 'available')
    throw new SessionFilesError(archive?.status === 'deleted');
  const { mainFile, folder } = archive;
  const root = `gs://${sessionArchiveBucketName(getProjectId())}/`;
  const parsed = folder.startsWith(root)
    ? parseArchiveName(folder.slice(root.length))
    : undefined;
  if (!parsed) throw new SessionFilesError(false);
  const { kind, place, agent } = parsed;
  const [owner, end, ...rest] = parsed.path;
  const ownsFolder = owner === sessionId;
  const beside = `${root}runs/${place}/${agent}/`;
  const resumeFile = `${beside}${sessionId}.export.json`;
  const isWriterLayout = !!owner && end === '' && rest.length === 0;
  const isOwnMainFile =
    kind === 'hosts'
      ? mainFile.startsWith(folder) &&
        (ownsFolder ||
          parseClaudeSubagentPath(mainFile)?.sessionId === sessionId)
      : kind === 'runs' &&
        ownsFolder &&
        // The folder that holds every subagent of the run.
        sessionId !== 'subagents' &&
        [
          `${beside}${sessionId}.jsonl`,
          `${beside}subagents/${sessionId}.jsonl`,
          resumeFile,
        ].includes(mainFile);
  if (!isWriterLayout || !isOwnMainFile) throw new SessionFilesError(false);
  // Named one by one, because a stored record can hold other fields.
  return {
    folder,
    mainFile,
    expiresAt: archive.expiresAt,
    ownsFolder,
    mainName:
      kind === 'hosts' ? mainFile.slice(folder.length) : baseName(mainFile),
    ...(kind === 'runs' &&
      session?.source === 'issue-agent' &&
      session.transcriptGcsUri !== undefined &&
      session.resumeGcsUri === resumeFile &&
      mainFile !== resumeFile && { resumeFile }),
  };
}

export async function listSessionFiles(sessionId: string) {
  const session = await sessionFolder(sessionId);
  const { mainFile, mainName, folder, resumeFile } = session;
  const stored = session.ownsFolder ? await listTranscriptFolder(folder) : [];
  const main =
    stored.find(({ uri }) => uri === mainFile) ??
    (await openTranscriptFile(mainFile));
  if (!main) throw new SessionFilesError(false);
  const resume = resumeFile && (await openTranscriptFile(resumeFile));
  return {
    main: mainName,
    expiresAt: session.expiresAt,
    files: [
      { name: mainName, bytes: main.bytes },
      ...(resume ? [{ name: baseName(resume.uri), bytes: resume.bytes }] : []),
      ...stored
        .filter(({ uri }) => uri !== mainFile)
        .map(({ uri, bytes }) => ({ name: uri.slice(folder.length), bytes })),
    ],
  };
}

/** Deletes a session's archived files, or `undefined` unless its entry already
 * says so: without that, a host would upload them again. */
export async function deleteSessionFiles(
  sessionId: string,
): Promise<number | undefined> {
  const entry = await readSessionDoc(sessionId);
  return entry?.transcriptArchive?.status === 'deleted'
    ? deleteArchivedSession(sessionId)
    : undefined;
}

const refused = (status: number, error: string) =>
  Response.json({ error }, { status });

/** The bytes a `Range` header asks for. Any form but `bytes=<start>-<end>` is
 * ignored, which HTTP allows. */
function requestedRange(header: string | null | undefined, bytes: number) {
  const [, first, last] = /^bytes=(\d+)-(\d+)$/u.exec(header ?? '') ?? [];
  if (first === undefined || last === undefined || bytes === 0)
    return undefined;
  const start = Number(first);
  if (start > Number(last)) return undefined;
  return start < bytes
    ? { start, end: Math.min(Number(last), bytes - 1) }
    : 'unsatisfiable';
}

/** `GET /views/sessions/{id}/files/{name}` (docs/console-api.md#views): the
 * file itself, streamed, which the JSON API cannot do. */
export async function sessionFileResponse(options: {
  admin: boolean;
  authenticated: boolean;
  /** Path segments as received. */
  id: string;
  name: string;
  /** The `Range` header. */
  range?: string | null;
}): Promise<Response> {
  if (!options.admin)
    return refused(
      options.authenticated ? 403 : 401,
      'Console admin access required',
    );
  let id: string;
  let name: string;
  try {
    id = decodeURIComponent(options.id);
    name = decodeURIComponent(options.name);
  } catch {
    return refused(400, 'Malformed path');
  }
  if (id.length > 256 || id.includes('/')) return refused(404, 'No such file');
  try {
    const session = await sessionFolder(id);
    if (name !== session.mainName && !session.ownsFolder)
      return refused(404, 'No such file');
    const file = await openTranscriptFile(
      name === session.mainName
        ? session.mainFile
        : session.resumeFile && name === baseName(session.resumeFile)
          ? session.resumeFile
          : `${session.folder}${name}`,
    );
    if (!file) return refused(404, 'No such file');
    const range = requestedRange(options.range, file.bytes);
    if (range === 'unsatisfiable')
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${file.bytes}` },
      });
    return new Response(Readable.toWeb(file.open(range)) as ReadableStream, {
      status: range ? 206 : 200,
      headers: {
        ETag: `"${file.version}"`,
        'Accept-Ranges': 'bytes',
        ...(range && {
          'Content-Range': `bytes ${range.start}-${range.end}/${file.bytes}`,
        }),
        'Content-Type': file.contentType,
        // Agent output, which a browser must never render as a page.
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        // The host cuts any response off at about 32 MiB, so a reader compares
        // this and asks for a larger file in ranges.
        'X-LCARS-File-Bytes': String(file.bytes),
      },
    });
  } catch (error) {
    if (error instanceof SessionFilesError)
      return refused(error.deleted ? 410 : 404, error.message);
    logger.error('agent-lcars: session file read failed: %s', String(error));
    return refused(503, 'The archive could not be read');
  }
}
