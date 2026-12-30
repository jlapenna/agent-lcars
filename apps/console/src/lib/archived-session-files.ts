import {
  type AvailableTranscriptArchive,
  parseArchiveName,
  parseClaudeSubagentPath,
  sessionArchiveBucketName,
  type SessionDoc,
} from '@agent-lcars/telemetry';
import { getProjectId } from '@agent-lcars/util-server';

/** The session has no archived files to read. */
export class SessionFilesError extends Error {
  constructor(readonly deleted: boolean) {
    super(deleted ? 'The transcript was deleted' : 'No archived files');
  }
}

export const baseName = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);

interface SessionFolder extends Pick<
  AvailableTranscriptArchive,
  'folder' | 'mainFile' | 'uploadedAt' | 'expiresAt'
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
export function archivedSessionFiles(
  sessionId: string,
  session: SessionDoc | undefined,
): SessionFolder {
  const archive = session?.transcriptArchive;
  if (!session || archive?.status !== 'available')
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
    uploadedAt: archive.uploadedAt,
    expiresAt: archive.expiresAt,
    ownsFolder,
    mainName:
      kind === 'hosts' ? mainFile.slice(folder.length) : baseName(mainFile),
    ...(kind === 'runs' &&
      session.source === 'issue-agent' &&
      session.transcriptGcsUri !== undefined &&
      session.resumeGcsUri === resumeFile &&
      mainFile !== resumeFile && { resumeFile }),
  };
}
