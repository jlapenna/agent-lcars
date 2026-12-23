import type {
  CliTranscriptArchive,
  LiveTranscriptWindow,
  SessionDoc,
} from '@agent-lcars/telemetry';

export type ArchiveSession = Pick<
  SessionDoc,
  'sessionId' | 'source' | 'agent' | 'repo'
> & { host?: string; cliTranscriptArchive?: CliTranscriptArchive };
export interface CliArchiveDependencies {
  env: NodeJS.ProcessEnv;
  now: () => Date;
  id: () => string;
  host: string;
  repos: readonly string[];
  bucket: string;
  updateLive?: (
    session: ArchiveSession,
    previous: LiveTranscriptWindow | undefined,
    next: LiveTranscriptWindow | undefined,
  ) => Promise<boolean>;
  onLiveStart?: () => void;
  changes?: (file: string) => AsyncIterable<void>;
  maxBytes?: number;
  maxLineBytes?: number;
  getSession: (sessionId: string) => Promise<ArchiveSession | undefined>;
  /** Claim and publish use the same session identity fence as getSession. */
  claim: (session: ArchiveSession, captureId: string) => Promise<void>;
  fail: (session: ArchiveSession, captureId: string) => Promise<void>;
  publish: (
    session: ArchiveSession,
    captureId: string,
    uri: string,
    expiresAt: string,
  ) => Promise<boolean>;
  revoke: (session: ArchiveSession) => Promise<string | undefined>;
  upload: (
    object: string,
    source: NodeJS.ReadableStream,
    byteLength: number,
  ) => Promise<void>;
  remove: (object: string) => Promise<void>;
}
