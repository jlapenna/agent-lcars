import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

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

/** Hands `line` the session as the JSONL `openclawAdapter` reads, one line at
 * a time. False if this agent has no such session. Throws rather than leave
 * out an event. */
function eachLine(
  stateDirectory: string,
  agentId: string,
  sessionId: string,
  line: (text: string) => void,
): boolean {
  return withDatabase(stateDirectory, agentId, (database) => {
    const row = database
      .prepare(`${SESSIONS} AND w.session_id = ?`)
      .get(sessionId);
    if (!row) return false;
    const session = { agentId, ...sessionRow.parse(row) };
    line(
      JSON.stringify({ type: OPENCLAW_SESSION_RECORD, version: 1, ...session }),
    );
    let archived: Map<number, string> | undefined;
    const stored = database
      .prepare(
        `SELECT seq, event_json AS json, event_zstd AS zstd
         FROM transcript_events WHERE session_id = ? ORDER BY seq`,
      )
      .iterate(sessionId);
    for (const event of stored) {
      const { seq, json, zstd } = eventRow.parse(event);
      if (!json && !zstd)
        archived ??= archivedEvents(
          database,
          path.join(
            agentsDirectory(stateDirectory),
            agentId,
            'sessions',
            'cold',
          ),
          sessionId,
        );
      const contents =
        json ??
        (zstd
          ? zstdDecompressSync(zstd, {
              maxOutputLength: MAX_EVENT_BYTES,
            }).toString('utf8')
          : archived?.get(seq));
      if (contents === undefined)
        throw new Error(`OpenClaw event ${seq} is not in its archive`);
      line(contents);
    }
    return true;
  });
}

export function readOpenclawSession(
  stateDirectory: string,
  sessionId: string,
  agent?: string,
): string {
  const found = agentIds(stateDirectory, agent).flatMap((agentId) => {
    const lines: string[] = [];
    return eachLine(stateDirectory, agentId, sessionId, (text) =>
      lines.push(text),
    )
      ? [`${lines.join('\n')}\n`]
      : [];
  });
  if (found.length > 1)
    throw new Error('Several OpenClaw agents hold this session; add --agent');
  if (found[0] === undefined)
    throw new Error('OpenClaw has no such session here');
  return found[0];
}

const activityRow = z.object({
  sessionId: z.string(),
  startedAt: z.number(),
  lastEvent: z.number(),
  eventAt: z.number(),
  lastTrace: z.number().nullable(),
  traceAt: z.number().nullable(),
});

/** What a sign-in record holds beside its secrets. `keyRef` and the like name
 * a secret kept elsewhere. */
const PUBLIC_FIELD = /^(?:type|provider|email|displayName|mode|\w+Ref)$/u;

function credentialFields(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, field]) =>
    PUBLIC_FIELD.test(name) ? [] : credentialFields(field),
  );
}

/** The model sign-ins every OpenClaw agent here keeps in its database. */
export function openclawSignIns(stateDirectory: string): string[] {
  if (!fs.existsSync(agentsDirectory(stateDirectory))) return [];
  return agentIds(stateDirectory).flatMap((agentId) =>
    withDatabase(stateDirectory, agentId, (database) =>
      database
        .prepare('SELECT store_json AS json FROM auth_profile_store')
        .all()
        .flatMap(({ json }) => credentialFields(JSON.parse(String(json)))),
    ),
  );
}

export interface OpenclawActivity {
  agentId: string;
  sessionId: string;
  startedAt: number;
  changedAt: number;
  /** Differs whenever an event or a trace record was added. */
  version: string;
  hasTrace: boolean;
}

/** When each stored session last changed. Empty without OpenClaw. */
export function listOpenclawActivity(
  stateDirectory: string,
): OpenclawActivity[] {
  if (!fs.existsSync(agentsDirectory(stateDirectory))) return [];
  const last = (column: string, table: string) =>
    `(SELECT ${column} FROM ${table} e WHERE e.session_id = w.session_id
      ORDER BY seq DESC LIMIT 1)`;
  return agentIds(stateDirectory).flatMap((agentId) =>
    withDatabase(stateDirectory, agentId, (database) =>
      database
        .prepare(
          `SELECT * FROM (
             SELECT w.session_id AS sessionId,
                    coalesce(w.started_at, w.created_at) AS startedAt,
                    ${last('seq', 'transcript_events')} AS lastEvent,
                    ${last('created_at', 'transcript_events')} AS eventAt,
                    ${last('seq', 'trajectory_runtime_events')} AS lastTrace,
                    ${last('created_at', 'trajectory_runtime_events')} AS traceAt
             FROM session_windows w)
           WHERE lastEvent IS NOT NULL`,
        )
        .all()
        .map((row) => {
          const { sessionId, startedAt, ...at } = activityRow.parse(row);
          return {
            agentId,
            sessionId,
            startedAt,
            changedAt: Math.max(at.eventAt, at.traceAt ?? 0),
            version: Object.values(at).join('-'),
            hasTrace: at.lastTrace !== null,
          };
        }),
    ),
  );
}

export class OpenclawTooLarge extends Error {}

/** Writes lines to a new private file, up to `maxBytes`. */
function writeLines(
  file: string,
  maxBytes: number,
  write: (line: (text: string) => void) => void,
): void {
  const output = fs.openSync(file, 'wx', 0o600);
  let bytes = 0;
  try {
    write((text) => {
      const contents = Buffer.from(`${text}\n`);
      bytes += contents.length;
      if (bytes > maxBytes) throw new OpenclawTooLarge();
      fs.writeFileSync(output, contents);
    });
  } finally {
    fs.closeSync(output);
  }
}

export function writeOpenclawSession(
  stateDirectory: string,
  agentId: string,
  sessionId: string,
  file: string,
  maxBytes: number,
): void {
  writeLines(file, maxBytes, (line) => {
    if (!eachLine(stateDirectory, agentId, sessionId, line))
      throw new Error('OpenClaw has no such session here');
  });
}

const traceRow = z.discriminatedUnion('codec', [
  z.object({ codec: z.null(), json: z.string().min(1) }),
  z.object({ codec: z.literal('br'), payload: z.instanceof(Uint8Array) }),
]);

/** The runtime trace: what each run sent to the model and got back. */
export function writeOpenclawTrace(
  stateDirectory: string,
  agentId: string,
  sessionId: string,
  file: string,
  maxBytes: number,
): void {
  writeLines(file, maxBytes, (line) =>
    withDatabase(stateDirectory, agentId, (database) => {
      for (const stored of database
        .prepare(
          `SELECT event_codec AS codec, event_json AS json,
                  event_payload AS payload
           FROM trajectory_runtime_events WHERE session_id = ? ORDER BY seq`,
        )
        .iterate(sessionId)) {
        const row = traceRow.parse(stored);
        line(
          row.codec === null
            ? row.json
            : brotliDecompressSync(row.payload, {
                maxOutputLength: maxBytes,
              }).toString('utf8'),
        );
      }
    }),
  );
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
