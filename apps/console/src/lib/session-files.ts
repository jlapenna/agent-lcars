import 'server-only';

import { Readable } from 'node:stream';

import { logger } from '@agent-lcars/logging';
import {
  type AvailableTranscriptArchive,
  parseClaudeSubagentPath,
  sessionArchiveBucketName,
} from '@agent-lcars/telemetry';
import {
  listTranscriptFolder,
  openTranscriptFile,
} from '@agent-lcars/telemetry/server';
import { getProjectId } from '@agent-lcars/util-server';

import type { ConsoleViewer } from './console-router';
import { readSessionDoc } from './work-sessions';

/** The session has no archived files to read. */
export class SessionFilesError extends Error {
  constructor(readonly deleted: boolean) {
    super(deleted ? 'The transcript was deleted' : 'No archived files');
  }
}

const baseName = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);

interface SessionFolder extends AvailableTranscriptArchive {
  mainName: string;
  /** False for a subagent stored with its parent. */
  ownsFolder: boolean;
}

/** Where a session's files are. Any host can write an entry, so an address
 * counts only if it is one the archive's writers use for this very session. */
async function sessionFolder(sessionId: string): Promise<SessionFolder> {
  const archive = (await readSessionDoc(sessionId))?.transcriptArchive;
  if (archive?.status !== 'available')
    throw new SessionFilesError(archive?.status === 'deleted');
  const { mainFile, folder } = archive;
  const ownsFolder = folder.endsWith(`/${sessionId}/`);
  const inFolder = mainFile.startsWith(folder);
  // A runner stores the main file beside the folder.
  const beside = folder.slice(0, -`${sessionId}/`.length);
  const isOwnMainFile = ownsFolder
    ? inFolder ||
      [
        `${beside}${sessionId}.jsonl`,
        `${beside}${sessionId}.export.json`,
        `${beside}subagents/${sessionId}.jsonl`,
      ].includes(mainFile)
    : inFolder &&
      folder.endsWith('/') &&
      parseClaudeSubagentPath(mainFile)?.sessionId === sessionId;
  if (
    !folder.startsWith(`gs://${sessionArchiveBucketName(getProjectId())}/`) ||
    !isOwnMainFile
  )
    throw new SessionFilesError(false);
  return {
    ...archive,
    ownsFolder,
    mainName: inFolder ? mainFile.slice(folder.length) : baseName(mainFile),
  };
}

export async function listSessionFiles(sessionId: string) {
  const session = await sessionFolder(sessionId);
  const { mainFile, mainName, folder } = session;
  const stored = session.ownsFolder ? await listTranscriptFolder(folder) : [];
  const main =
    stored.find(({ uri }) => uri === mainFile) ??
    (await openTranscriptFile(mainFile));
  if (!main) throw new SessionFilesError(false);
  return {
    main: mainName,
    expiresAt: session.expiresAt,
    files: [
      { name: mainName, bytes: main.bytes },
      ...stored
        .filter(({ uri }) => uri !== mainFile)
        .map(({ uri, bytes }) => ({ name: uri.slice(folder.length), bytes })),
    ],
  };
}

const refused = (status: number, error: string) =>
  Response.json({ error }, { status });

/** `GET /views/sessions/{id}/files/{name}` (docs/console-api.md#views): the
 * file itself, streamed, which the JSON API cannot do. */
export async function sessionFileResponse(options: {
  viewer: ConsoleViewer | undefined;
  authenticated: boolean;
  /** Path segments as received. */
  id: string;
  name: string;
}): Promise<Response> {
  if (!options.viewer)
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
      name === session.mainName ? session.mainFile : `${session.folder}${name}`,
    );
    if (!file) return refused(404, 'No such file');
    return new Response(Readable.toWeb(file.open()) as ReadableStream, {
      headers: {
        'Content-Type': file.contentType,
        // Agent output, which a browser must never render as a page.
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        // Cloud Run refuses a response over 32 MiB that states its length.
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
