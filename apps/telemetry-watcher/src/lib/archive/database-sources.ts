import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { isSafeIdentifier } from '@agent-lcars/telemetry';

import { snapshotAntigravityDatabase } from '../antigravity-conversation';
import {
  listOpenclawActivity,
  type OpenclawActivity,
  openclawStateDirectory,
  OpenclawTooLarge,
  writeOpenclawSession,
  writeOpenclawTrace,
} from '../openclaw-sessions';
import {
  exportHostOpenCodeSession,
  hostOpenCodeDatabase,
  isOpenCodeOutputLimit,
  listHostOpenCodeSessions,
} from '../opencode-export-capture';
import { SessionGap } from './session-gap';
import type {
  SessionSource,
  SourceFile,
  SourceSession,
} from './source-session';

const MAX_CAPTURED_BYTES = 128 * 1024 * 1024;

const versionOf = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

/** Any failure to write a session out is a gap, never a partial copy. */
async function capturing<T>(
  isTooLarge: (error: unknown) => boolean,
  write: () => T | Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof SessionGap) throw error;
    // The cause can quote the session.
    throw new SessionGap(isTooLarge(error) ? 'too_large' : 'unreadable');
  }
}

function opencodeSource(env: NodeJS.ProcessEnv, home: string): SessionSource {
  const database = hostOpenCodeDatabase(env, home);
  return {
    agent: 'opencode',
    list: () =>
      listHostOpenCodeSessions(database).map((session): SourceSession => {
        const main: SourceFile = {
          path: database,
          name: `${session.id}.json`,
          modifiedAt: session.changedAt,
        };
        return {
          agent: 'opencode',
          sessionId: session.id,
          main,
          companions: [],
          changedAt: session.changedAt,
          version: versionOf(session.changedAt, session.lastSeq),
          startedAt: session.startedAt,
          cwds: [session.directory],
          capture: (directory) =>
            capturing(isOpenCodeOutputLimit, async () => {
              const file = path.join(directory, main.name);
              await exportHostOpenCodeSession({
                home,
                sessionId: session.id,
                directory: session.directory,
                outputPath: file,
                maxBytes: MAX_CAPTURED_BYTES,
              });
              return { main: { ...main, path: file }, companions: [] };
            }),
        };
      }),
  };
}

const ANTIGRAVITY_DATABASE = 'conversation.db';

/** The directories each conversation was opened in. Without them it is held
 * back while anything is excluded. */
function antigravityWorkspaces(root: string): Map<string, string[]> {
  const workspaces = new Map<string, string[]>();
  try {
    const database = new DatabaseSync(
      path.join(root, 'conversation_summaries.db'),
      { readOnly: true, timeout: 5000 },
    );
    try {
      for (const row of database
        .prepare(
          'SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries',
        )
        .iterate()) {
        const uris: unknown = JSON.parse(String(row['uris']) || '[]');
        if (!Array.isArray(uris)) continue;
        workspaces.set(
          String(row['id']),
          uris.map((uri) => fileURLToPath(String(uri))),
        );
      }
    } finally {
      database.close();
    }
  } catch {
    // Not there, or a new layout.
  }
  return workspaces;
}

function namesIn(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function antigravitySource(home: string): SessionSource {
  const root = path.join(home, '.gemini/antigravity-cli');
  const stat = (file: string) => fs.statSync(file, { throwIfNoEntry: false });
  const session = (
    id: string,
    workspaces: Map<string, string[]>,
  ): SourceSession[] => {
    const logs = path.join(root, 'brain', id, '.system_generated/logs');
    const databasePath = path.join(root, 'conversations', `${id}.db`);
    const [transcript] = ['transcript_full.jsonl', 'transcript.jsonl'].flatMap(
      (name): SourceFile[] => {
        const file = path.join(logs, name);
        const found = stat(file);
        return found?.isFile()
          ? [{ path: file, name: `${id}.jsonl`, modifiedAt: found.mtimeMs }]
          : [];
      },
    );
    const stored = stat(databasePath);
    const log = stat(`${databasePath}-wal`);
    const database: SourceFile | undefined = stored && {
      path: databasePath,
      name: ANTIGRAVITY_DATABASE,
      // Recent steps may still be in the write-ahead log. Reading the database
      // leaves an empty one, which is no change.
      modifiedAt: Math.max(stored.mtimeMs, log?.size ? log.mtimeMs : 0),
    };
    const main = transcript ?? database;
    if (!main) return [];
    const companions = transcript && database ? [database] : [];
    const times = [main, ...companions].map(({ modifiedAt }) =>
      Math.floor(modifiedAt),
    );
    return [
      {
        agent: 'antigravity',
        sessionId: id,
        main,
        companions,
        changedAt: Math.max(...times),
        version: versionOf(main.name, times),
        ...(stored?.birthtimeMs && { startedAt: stored.birthtimeMs }),
        cwds: workspaces.get(id) ?? [],
        capture: (directory) =>
          capturing(
            () => false,
            () => {
              if (!database) return { main, companions };
              const file = path.join(directory, database.name);
              snapshotAntigravityDatabase(databasePath, file);
              const copy = { ...database, path: file };
              return transcript
                ? { main: transcript, companions: [copy] }
                : { main: copy, companions: [] };
            },
          ),
      },
    ];
  };
  return {
    agent: 'antigravity',
    list: () => {
      const ids = new Set([
        ...namesIn(path.join(root, 'brain')),
        ...namesIn(path.join(root, 'conversations')).flatMap((name) =>
          name.endsWith('.db') ? [name.slice(0, -'.db'.length)] : [],
        ),
      ]);
      const workspaces = antigravityWorkspaces(root);
      return [...ids]
        .filter(isSafeIdentifier)
        .flatMap((id) => session(id, workspaces));
    },
  };
}

function openclawSource(env: NodeJS.ProcessEnv, home: string): SessionSource {
  const state = openclawStateDirectory(env, home);
  return {
    agent: 'openclaw',
    list: () => {
      const byId = new Map<string, OpenclawActivity[]>();
      for (const session of listOpenclawActivity(state))
        if (isSafeIdentifier(session.sessionId))
          byId.set(session.sessionId, [
            ...(byId.get(session.sessionId) ?? []),
            session,
          ]);
      return [...byId.values()].flatMap((sharing) =>
        sharing.slice(0, 1).map((first): SourceSession => {
          const { agentId, sessionId } = first;
          const changedAt = Math.max(...sharing.map((one) => one.changedAt));
          const session = {
            ...first,
            startedAt: Math.max(...sharing.map((one) => one.startedAt)),
            version: sharing.map(({ version }) => version).join('+'),
          };
          const file = (name: string): SourceFile => ({
            path: state,
            name,
            modifiedAt: changedAt,
          });
          const main = file(`${sessionId}.jsonl`);
          const companions = session.hasTrace ? [file('trace.jsonl')] : [];
          return {
            agent: 'openclaw',
            sessionId,
            main,
            companions,
            changedAt,
            version: session.version,
            startedAt: session.startedAt,
            capture: (directory) =>
              capturing(
                (error) => error instanceof OpenclawTooLarge,
                () => {
                  // One archived copy would overwrite the other.
                  if (sharing.length > 1) throw new SessionGap('duplicate_id');
                  const written = (
                    source: SourceFile,
                    write: typeof writeOpenclawSession,
                  ) => {
                    const target = path.join(directory, source.name);
                    write(
                      state,
                      agentId,
                      sessionId,
                      target,
                      MAX_CAPTURED_BYTES,
                    );
                    return { ...source, path: target };
                  };
                  return {
                    main: written(main, writeOpenclawSession),
                    companions: companions.map((trace) =>
                      written(trace, writeOpenclawTrace),
                    ),
                  };
                },
              ),
          };
        }),
      );
    },
  };
}

/** Agents that keep their sessions in a database, not in a file each. */
export function databaseSources(
  env: NodeJS.ProcessEnv,
  home: string,
): SessionSource[] {
  return [
    opencodeSource(env, home),
    antigravitySource(home),
    openclawSource(env, home),
  ];
}
