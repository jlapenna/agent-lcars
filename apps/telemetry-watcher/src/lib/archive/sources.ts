import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  parseClaudeSubagentPath,
  type SessionAgent,
} from '@agent-lcars/telemetry';

import { sessionIdFromTranscriptPath } from '../transcript-file';
import { databaseSources } from './database-sources';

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

const COMPRESSED = '.zst';

export const isCompressed = (file: string) => file.endsWith(COMPRESSED);

/** Regular files below `directory`, never through a symbolic link. */
function filesUnder(directory: string, recursive = true): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true, recursive });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function sourceFile(file: string, name: string): SourceFile[] {
  try {
    return [{ path: file, name, modifiedAt: fs.statSync(file).mtimeMs }];
  } catch (error) {
    // Removed since it was listed.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function sourceSession(
  agent: SessionAgent,
  file: string,
  companionsOf: (file: string) => SourceFile[],
): SourceSession[] {
  const plain = isCompressed(file) ? file.slice(0, -COMPRESSED.length) : file;
  if (!plain.endsWith('.jsonl')) return [];
  const sessionId = sessionIdFromTranscriptPath(agent, plain);
  if (!sessionId) return [];
  const [main] = sourceFile(file, `${sessionId}.jsonl`);
  if (!main) return [];
  const companions = companionsOf(file);
  const files = [main, ...companions];
  const version = createHash('sha256');
  // Not the size: Codex compresses a session later and keeps its time.
  for (const { name, modifiedAt } of files)
    version.update(`${name}\0${Math.floor(modifiedAt)}\0`);
  return [
    {
      agent,
      sessionId,
      main,
      companions,
      changedAt: Math.max(...files.map(({ modifiedAt }) => modifiedAt)),
      version: version.digest('hex').slice(0, 32),
    },
  ];
}

/** Keeps the newest file of a session that is stored twice, such as while
 * Codex compresses it. */
function newestPerSession(sessions: SourceSession[]): SourceSession[] {
  const newest = new Map<string, SourceSession>();
  for (const session of sessions) {
    const other = newest.get(session.sessionId);
    if (
      !other ||
      session.changedAt > other.changedAt ||
      (session.changedAt === other.changedAt && isCompressed(other.main.path))
    )
      newest.set(session.sessionId, session);
  }
  return [...newest.values()];
}

/** The session without the files of subagents whose transcripts were deleted,
 * nor the log of model calls all subagents share. */
export function withoutSubagents(
  session: SourceSession,
  deleted: ReadonlySet<string>,
): SourceSession {
  if (deleted.size === 0) return session;
  const prefixes = session.companions.flatMap(({ path: file, name }) =>
    deleted.has(parseClaudeSubagentPath(file)?.sessionId ?? '')
      ? [name.slice(0, -'jsonl'.length)]
      : [],
  );
  return {
    ...session,
    companions: session.companions.filter(
      ({ name }) =>
        !name.startsWith('subagents/model-calls/') &&
        !prefixes.some((prefix) => name.startsWith(prefix)),
    ),
  };
}

const CLAUDE_COMPANIONS = ['subagents', 'tool-results'];

function claudeCompanions(transcript: string): SourceFile[] {
  const folder = transcript.slice(0, -'.jsonl'.length);
  return CLAUDE_COMPANIONS.flatMap((name) =>
    filesUnder(path.join(folder, name)),
  )
    .sort()
    .flatMap((file) => sourceFile(file, path.relative(folder, file)));
}

export function sessionSources(
  env: NodeJS.ProcessEnv,
  home: string,
): SessionSource[] {
  const claude = path.join(
    env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude'),
    'projects',
  );
  const codex = env['CODEX_HOME'] || path.join(home, '.codex');
  const source = (
    agent: SessionAgent,
    files: () => string[],
    companionsOf: (file: string) => SourceFile[] = () => [],
  ): SessionSource => ({
    agent,
    list: () =>
      newestPerSession(
        files().flatMap((file) => sourceSession(agent, file, companionsOf)),
      ),
  });
  return [
    source(
      'claude-code',
      () =>
        fs.existsSync(claude)
          ? fs
              .readdirSync(claude, { withFileTypes: true })
              .filter((entry) => entry.isDirectory())
              .flatMap(({ name }) => filesUnder(path.join(claude, name), false))
          : [],
      claudeCompanions,
    ),
    source('codex', () =>
      ['sessions', 'archived_sessions'].flatMap((name) =>
        filesUnder(path.join(codex, name)),
      ),
    ),
    source('pi', () => filesUnder(path.join(home, '.pi/agent/sessions'))),
    ...databaseSources(env, home),
  ];
}
