import type { SessionAgent } from '@agent-lcars/telemetry';

export interface SourceFile {
  path: string;
  /** Path under the session's folder in the archive. */
  name: string;
  modifiedAt: number;
}

/** One session as its agent stores it. */
export interface SourceSession {
  agent: SessionAgent;
  sessionId: string;
  main: SourceFile;
  companions: SourceFile[];
  /** When any of its files last changed. */
  changedAt: number;
  /** Differs whenever a file was added or changed. */
  version: string;
  /** What the agent's database says, beside what the files record. */
  startedAt?: number;
  cwds?: string[];
  /** Set for a session kept in a database: writes it out below `directory`,
   * unredacted, and returns the files to read instead. They are made again each
   * time, so they may shrink a little. */
  capture?: (directory: string) => Promise<SessionFiles>;
}

export type SessionFiles = Pick<SourceSession, 'main' | 'companions'>;

export interface SessionSource {
  agent: SessionAgent;
  /** Throws if a directory that exists cannot be read. */
  list(): SourceSession[];
}
