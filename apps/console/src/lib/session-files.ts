import 'server-only';

import { Readable } from 'node:stream';

import { logger } from '@agent-lcars/logging';
import {
  deleteArchivedSession,
  listTranscriptFolder,
  openTranscriptFile,
} from '@agent-lcars/telemetry/server';

import {
  archivedSessionFiles,
  baseName,
  SessionFilesError,
} from './archived-session-files';
import { deleteSessionPassages } from './transcript-index';
import { readSessionDoc } from './work-sessions';

const sessionFolder = async (sessionId: string) =>
  archivedSessionFiles(sessionId, await readSessionDoc(sessionId));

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
    uploadedAt: session.uploadedAt,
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
  if (entry?.transcriptArchive?.status !== 'deleted') return undefined;
  const files = await deleteArchivedSession(sessionId);
  // Last, so a file still being indexed finds itself gone.
  await deleteSessionPassages(sessionId);
  return files;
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
