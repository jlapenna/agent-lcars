import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { openclawAdapter } from '@agent-lcars/telemetry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { executeOpenclawCommand } from './openclaw-sessions';

// The tables and columns the reader uses, as OpenClaw 2026.12.11 has them.
const SCHEMA = `
  CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY,
    current_session_id TEXT, label TEXT, display_name TEXT);
  CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT,
    created_at INTEGER, started_at INTEGER, ended_at INTEGER, status TEXT,
    channel TEXT, spawned_by TEXT, display_name TEXT);
  CREATE TABLE transcript_events (session_id TEXT, seq INTEGER,
    event_json TEXT, event_zstd BLOB, PRIMARY KEY (session_id, seq));
  CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY,
    generation TEXT, archive_name TEXT, archive_sha256 TEXT,
    event_count INTEGER, raw_bytes INTEGER, last_seq INTEGER,
    archive_blob BLOB);
  CREATE TABLE session_transcript_cold_archive_chunks (session_id TEXT,
    chunk_index INTEGER, archive_name TEXT, archive_sha256 TEXT,
    event_count INTEGER, raw_bytes INTEGER, last_seq INTEGER,
    archive_blob BLOB, PRIMARY KEY (session_id, chunk_index));`;

let state: string;
beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-'));
});
afterEach(() => fs.rmSync(state, { recursive: true }));

function agentDatabase(agent: string): DatabaseSync {
  const directory = path.join(state, 'agents', agent);
  fs.mkdirSync(path.join(directory, 'agent'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'sessions/cold'), { recursive: true });
  const database = new DatabaseSync(
    path.join(directory, 'agent/openclaw-agent.sqlite'),
  );
  database.exec(SCHEMA);
  return database;
}

const events = (id: string) => [
  // Spacing the reader must not normalize.
  `{"type": "session", "id": "${id}", "timestamp": "2026-12-26T00:00:00.000Z", "cwd": "/w"}`,
  '{"type":"message","message":{"role":"user","content":"naïve"}}',
  '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}',
];

function addSession(database: DatabaseSync, id: string, startedAt: number) {
  database
    .prepare(
      `INSERT INTO session_windows (session_id, session_key, created_at, status)
       VALUES (?, ?, ?, 'done')`,
    )
    .run(id, `key:${id}`, startedAt);
}

function pack(id: string, from: number, lines: readonly string[]) {
  const packed = zstdCompressSync(
    [
      { kind: 'header', version: 1, sessionId: id, generation: 'g' },
      ...lines.map((event_json, i) => ({
        kind: 'event',
        row: { seq: from + i, event_json, created_at: 0 },
      })),
      { kind: 'index', row: {} },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join(''),
  );
  const sha = createHash('sha256').update(packed).digest('hex');
  return {
    packed,
    values: [
      `${sha}.jsonl.zst`,
      sha,
      lines.length,
      Buffer.byteLength(lines.join('\n')),
      from + lines.length - 1,
    ] as const,
  };
}

const COLUMNS =
  'archive_name, archive_sha256, event_count, raw_bytes, last_seq, archive_blob';

/** Moves a session's events to a cold archive file, as OpenClaw does. */
function addArchived(database: DatabaseSync, agent: string, id: string) {
  addSession(database, id, 1000);
  const lines = events(id);
  lines.forEach((_, seq) =>
    database
      .prepare('INSERT INTO transcript_events VALUES (?, ?, NULL, NULL)')
      .run(id, seq),
  );
  const { packed, values } = pack(id, 0, lines);
  const file = path.join(state, 'agents', agent, 'sessions/cold', values[0]);
  fs.writeFileSync(file, packed);
  database
    .prepare(
      `INSERT INTO session_transcript_cold_archives
       (session_id, generation, ${COLUMNS}) VALUES (?, 'g', ?, ?, ?, ?, ?, NULL)`,
    )
    .run(id, ...values);
  return file;
}

function run(...args: string[]) {
  let out = '';
  let err = '';
  const code = executeOpenclawCommand(args, {
    stateDirectory: state,
    out: (text) => (out += text),
    err: (text) => (err += text),
  });
  return { code, out, err };
}

describe('lcars session openclaw', () => {
  it('reads plain and compressed events exactly as stored', () => {
    const database = agentDatabase('main');
    addSession(database, 'live', 2000);
    database.exec(
      `INSERT INTO session_nodes VALUES ('key:live', 'live', NULL, 'Importer')`,
    );
    const [header, user, reply] = events('live');
    const insert = database.prepare(
      'INSERT INTO transcript_events VALUES (?, ?, ?, ?)',
    );
    insert.run('live', 2, null, zstdCompressSync(reply));
    insert.run('live', 0, header, null);
    insert.run('live', 1, user, null);
    database.close();

    const { code, out } = run('read', 'live');
    expect(code).toBe(0);
    const [record, ...rest] = out.trimEnd().split('\n');
    expect(JSON.parse(record)).toEqual({
      type: 'openclaw_session',
      version: 1,
      agentId: 'main',
      sessionId: 'live',
      sessionKey: 'key:live',
      title: 'Importer',
      status: 'done',
      startedAt: '1970-01-01T00:00:02.000Z',
    });
    expect(rest).toEqual([header, user, reply]);
    expect(openclawAdapter.reduce(out.split('\n'))).toMatchObject([
      { sessionId: 'live', title: 'Importer', turns: 1 },
    ]);
  });

  it('reads an archived session, and refuses a damaged archive', () => {
    const database = agentDatabase('main');
    const file = addArchived(database, 'main', 'old');
    expect(run('read', 'old').out.trimEnd().split('\n').slice(1)).toEqual(
      events('old'),
    );

    database.exec(
      'UPDATE session_transcript_cold_archives SET event_count = 4',
    );
    expect(run('read', 'old')).toMatchObject({ code: 1, out: '' });
    database.exec(
      'UPDATE session_transcript_cold_archives SET event_count = 3',
    );
    fs.appendFileSync(file, 'x');
    expect(run('read', 'old')).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining('does not match its record'),
    });
    fs.rmSync(file);
    expect(run('read', 'old')).toMatchObject({ code: 1, out: '' });
    database.close();
  });

  it('reads an archive split into chunks held in the database', () => {
    const database = agentDatabase('main');
    fs.rmSync(addArchived(database, 'main', 'big'));
    const lines = events('big');
    [lines.slice(0, 2), lines.slice(2)].forEach((part, index) => {
      const { packed, values } = pack('big', index * 2, part);
      database
        .prepare(
          `INSERT INTO session_transcript_cold_archive_chunks
           (session_id, chunk_index, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('big', index, ...values, packed);
    });
    database.close();
    expect(run('read', 'big').out.trimEnd().split('\n').slice(1)).toEqual(
      lines,
    );
  });

  it('lists every agent newest first, without empty sessions', () => {
    const main = agentDatabase('main');
    addArchived(main, 'main', 'old');
    addSession(main, 'empty', 9000);
    main.close();
    const ebay = agentDatabase('ebay');
    addSession(ebay, 'new', 5000);
    ebay
      .prepare('INSERT INTO transcript_events VALUES (?, 0, ?, NULL)')
      .run('new', events('new')[0]);
    ebay.close();
    const ids = (...args: string[]) =>
      run('list', ...args)
        .out.trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line).sessionId);
    expect(ids()).toEqual(['new', 'old']);
    expect(ids('--agent', 'main')).toEqual(['old']);
  });

  it('asks which agent when two hold the same session', () => {
    for (const agent of ['main', 'ebay']) {
      const database = agentDatabase(agent);
      addArchived(database, agent, 'same');
      database.close();
    }
    expect(run('read', 'same').err).toContain('--agent');
    expect(run('read', 'same', '--agent', 'ebay').code).toBe(0);
  });

  it('fails for what is not there and for wrong usage', () => {
    expect(run('list').code).toBe(1);
    agentDatabase('main').close();
    expect(run('read', 'missing').code).toBe(1);
    expect(run('list', '--agent', '../main').code).toBe(1);
    for (const args of [
      [],
      ['read'],
      ['list', 'x'],
      ['read', 'a', 'b'],
      ['--no'],
    ])
      expect(run(...args).code).toBe(2);
    expect(run('--help').code).toBe(0);
  });
});
