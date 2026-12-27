import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { zstdDecompressSync } from 'node:zlib';

import { OPENCLAW_SESSION_RECORD } from '@agent-lcars/telemetry';
import { z } from 'zod';

/**
 * Reads the sessions OpenClaw keeps on this host
 * (docs/hooks-telemetry-design.md, "OpenClaw sessions"). Checked against
 * OpenClaw 2026.12.11, agent database version 47.
 */
export const OPENCLAW_USAGE = `usage: lcars session openclaw list [--agent <id>]
       lcars session openclaw read <session-id> [--agent <id>]

Reads the OpenClaw sessions stored on this host. Nothing is uploaded.

  list  one JSON record per session, newest first
  read  that session as JSONL: its record, then every event as stored.
        Complete and unredacted, so treat it as private
`;

/** OpenClaw's own limits for one event and one archive. */
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

export interface OpenclawSession {
  sessionId: string;
  agentId: string;
  sessionKey: string;
  title?: string;
  status?: string;
  channel?: string;
  startedAt?: string;
  endedAt?: string;
  /** Session key of the session that started this one. */
  spawnedBy?: string;
}

export function openclawStateDirectory(
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  return env['OPENCLAW_STATE_DIR'] || path.join(home, '.openclaw');
}

const text = z
  .string()
  .nullable()
  .transform((value) => value || undefined);
const time = z
  .number()
  .nullable()
  .transform((value) =>
    value === null ? undefined : new Date(value).toISOString(),
  );
const sessionRow = z.object({
  sessionId: z.string(),
  sessionKey: z.string(),
  title: text,
  status: text,
  channel: text,
  startedAt: time,
  endedAt: time,
  spawnedBy: text,
});
const eventRow = z.object({
  seq: z.number(),
  json: z.string().nullable(),
  zstd: z.instanceof(Uint8Array).nullable(),
});
const archiveRow = z.object({
  name: z.string().regex(/^[a-f0-9]{64}\.jsonl\.zst$/),
  sha256: z.string(),
  events: z.number(),
  bytes: z.number(),
  lastSeq: z.number(),
  generation: z.string(),
  blob: z.instanceof(Uint8Array).nullable(),
});
const coldRecord = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('header'),
    version: z.literal(1),
    sessionId: z.string(),
    generation: z.string(),
  }),
  z.object({
    kind: z.literal('event'),
    row: z.object({ seq: z.number(), event_json: z.string() }),
  }),
  // Search and navigation indexes, which hold nothing the events lack.
  z.object({ kind: z.enum(['identity', 'active', 'index', 'fts']) }),
]);

function agentsDirectory(stateDirectory: string): string {
  return path.join(stateDirectory, 'agents');
}

function databasePath(stateDirectory: string, agentId: string): string {
  return path.join(
    agentsDirectory(stateDirectory),
    agentId,
    'agent',
    'openclaw-agent.sqlite',
  );
}

function agentIds(stateDirectory: string, agent?: string): string[] {
  const all = fs
    .readdirSync(agentsDirectory(stateDirectory))
    .filter((id) => fs.existsSync(databasePath(stateDirectory, id)))
    .sort();
  if (agent === undefined) return all;
  if (!all.includes(agent))
    throw new Error(`OpenClaw has no agent "${agent}" here`);
  return [agent];
}

/** Runs `read` against one unchanging view of a database the Gateway may be
 * writing. */
function withDatabase<T>(
  stateDirectory: string,
  agentId: string,
  read: (database: DatabaseSync) => T,
): T {
  const database = new DatabaseSync(databasePath(stateDirectory, agentId), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    database.exec('BEGIN');
    return read(database);
  } finally {
    database.close();
  }
}

/** A session's name belongs to its key, so only the key's current session
 * may claim it. */
const SESSIONS = `
  SELECT w.session_id AS sessionId, w.session_key AS sessionKey,
         coalesce(n.label, n.display_name, w.display_name) AS title,
         w.status, w.channel,
         coalesce(w.started_at, w.created_at) AS startedAt,
         w.ended_at AS endedAt, w.spawned_by AS spawnedBy
  FROM session_windows w
  LEFT JOIN session_nodes n ON n.current_session_id = w.session_id
  WHERE EXISTS (SELECT 1 FROM transcript_events e
                WHERE e.session_id = w.session_id)`;

export function listOpenclawSessions(
  stateDirectory: string,
  agent?: string,
): OpenclawSession[] {
  return agentIds(stateDirectory, agent)
    .flatMap((agentId) =>
      withDatabase(stateDirectory, agentId, (database) =>
        database
          .prepare(SESSIONS)
          .all()
          .map((row) => ({ agentId, ...sessionRow.parse(row) })),
      ),
    )
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
}

function archivedEvents(
  database: DatabaseSync,
  coldDirectory: string,
  sessionId: string,
): Map<number, string> {
  const archive = `c.archive_name AS name, c.archive_sha256 AS sha256,
    c.event_count AS events, c.raw_bytes AS bytes, c.last_seq AS lastSeq,
    c.archive_blob AS blob`;
  const chunks = database
    .prepare(
      `SELECT ${archive}, a.generation
       FROM session_transcript_cold_archive_chunks c
       JOIN session_transcript_cold_archives a USING (session_id)
       WHERE c.session_id = ? ORDER BY c.chunk_index`,
    )
    .all(sessionId);
  const rows = chunks.length
    ? chunks
    : database
        .prepare(
          `SELECT ${archive}, c.generation
           FROM session_transcript_cold_archives c WHERE c.session_id = ?`,
        )
        .all(sessionId);
  const events = new Map<number, string>();
  for (const row of rows) {
    const { name, sha256, blob, ...expected } = archiveRow.parse(row);
    const damaged = new Error(
      `OpenClaw archive ${name} does not match its record`,
    );
    const packed = blob ?? fs.readFileSync(path.join(coldDirectory, name));
    if (createHash('sha256').update(packed).digest('hex') !== sha256)
      throw damaged;
    let count = 0;
    let bytes = -1;
    let last: number | undefined;
    const lines = zstdDecompressSync(packed, {
      maxOutputLength: MAX_ARCHIVE_BYTES,
    })
      .toString('utf8')
      .split('\n')
      .filter((line) => line.trim());
    for (const [index, line] of lines.entries()) {
      const record = coldRecord.parse(JSON.parse(line));
      if ((record.kind === 'header') !== (index === 0)) throw damaged;
      if (
        record.kind === 'header' &&
        (record.sessionId !== sessionId ||
          record.generation !== expected.generation)
      )
        throw damaged;
      if (record.kind !== 'event') continue;
      const { seq, event_json: json } = record.row;
      count += 1;
      bytes += Buffer.byteLength(json) + 1;
      last = seq;
      events.set(seq, json);
    }
    if (
      count !== expected.events ||
      bytes !== expected.bytes ||
      last !== expected.lastSeq
    )
      throw damaged;
  }
  return events;
}

/** The session as the JSONL `openclawAdapter` reads. Throws rather than
 * return part of it. */
export function readOpenclawSession(
  stateDirectory: string,
  sessionId: string,
  agent?: string,
): string {
  const found = agentIds(stateDirectory, agent).flatMap((agentId) =>
    withDatabase(stateDirectory, agentId, (database) => {
      const row = database
        .prepare(`${SESSIONS} AND w.session_id = ?`)
        .get(sessionId);
      if (!row) return [];
      const session = { agentId, ...sessionRow.parse(row) };
      const stored = database
        .prepare(
          `SELECT seq, event_json AS json, event_zstd AS zstd
           FROM transcript_events WHERE session_id = ? ORDER BY seq`,
        )
        .all(sessionId)
        .map((event) => eventRow.parse(event));
      const archived = stored.some((event) => !event.json && !event.zstd)
        ? archivedEvents(
            database,
            path.join(
              agentsDirectory(stateDirectory),
              agentId,
              'sessions',
              'cold',
            ),
            sessionId,
          )
        : undefined;
      const events = stored.map(({ seq, json, zstd }) => {
        const event =
          json ??
          (zstd
            ? zstdDecompressSync(zstd, {
                maxOutputLength: MAX_EVENT_BYTES,
              }).toString('utf8')
            : archived?.get(seq));
        if (event === undefined)
          throw new Error(`OpenClaw event ${seq} is not in its archive`);
        return event;
      });
      const record = { type: OPENCLAW_SESSION_RECORD, version: 1, ...session };
      return [[JSON.stringify(record), ...events, ''].join('\n')];
    }),
  );
  if (found.length > 1)
    throw new Error('Several OpenClaw agents hold this session; add --agent');
  if (found[0] === undefined)
    throw new Error('OpenClaw has no such session here');
  return found[0];
}

export function executeOpenclawCommand(
  args: readonly string[],
  deps: {
    readonly stateDirectory: string;
    readonly out: (text: string) => void;
    readonly err: (text: string) => void;
  },
): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        agent: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    deps.err(OPENCLAW_USAGE);
    return 2;
  }
  const { agent, help } = parsed.values;
  const [action, sessionId, ...rest] = parsed.positionals;
  if (help) {
    deps.out(OPENCLAW_USAGE);
    return 0;
  }
  const listing = action === 'list' && sessionId === undefined;
  if (!listing && !(action === 'read' && sessionId && rest.length === 0)) {
    deps.err(OPENCLAW_USAGE);
    return 2;
  }
  try {
    deps.out(
      listing
        ? listOpenclawSessions(deps.stateDirectory, agent)
            .map((session) => `${JSON.stringify(session)}\n`)
            .join('')
        : readOpenclawSession(deps.stateDirectory, sessionId, agent),
    );
    return 0;
  } catch (error) {
    deps.err(
      `Could not read OpenClaw sessions: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}
