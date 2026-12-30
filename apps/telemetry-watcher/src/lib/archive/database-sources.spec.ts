import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { redactDatabase } from '../antigravity-conversation';
import { secretByteRedactor } from '../runner-secrets';
import { readSession, StartedTooEarly } from './read-session';
import { SessionGap } from './session-gap';
import type { SourceSession } from './source-session';
import { sessionSources } from './sources';

const SECRET = 'sk-secret-value-0123456789';
const AT = Date.parse('2027-01-03T00:00:00.000Z');
const ID = '54a4d726-d9c7-4b8d-9690-57870d145dc4';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'database-sources-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function write(file: string, contents: string, mode = 0o600): string {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, { mode });
  return target;
}

function database(file: string, statements: string): DatabaseSync {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  const opened = new DatabaseSync(path.join(home, file));
  opened.exec(statements);
  return opened;
}

const list = (agent: string) =>
  sessionSources({}, home)
    .find((source) => source.agent === agent)
    ?.list() ?? [];

const read = (session: SourceSession | undefined, startedAfter = 0) =>
  readSession(session as SourceSession, {
    redact: secretByteRedactor([SECRET]),
    redactDatabase: (file) => redactDatabase(file, [SECRET]),
    stageDirectory: path.join(home, 'staging'),
    startedAfter: new Date(startedAfter),
  });

const staged = (name: string) =>
  fs.readFileSync(path.join(home, 'staging', name), 'utf8');

/** No unredacted copy may outlive the read. */
const expectNoCapture = () =>
  expect(
    fs
      .readdirSync(path.join(home, 'staging'))
      .filter((name) => name.startsWith('capture-')),
  ).toEqual([]);

it('lists nothing where none of the agents is installed', () => {
  for (const agent of ['opencode', 'antigravity', 'openclaw'])
    expect(list(agent)).toEqual([]);
});

function opencode(script: string): SourceSession | undefined {
  database(
    '.local/share/opencode/opencode.db',
    `CREATE TABLE session_v2 (id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
     CREATE TABLE session_message (session_id TEXT, seq INTEGER, time_updated INTEGER);
     INSERT INTO session_v2 VALUES ('ses_1', '/work/repo', ${AT}, ${AT + 1000});
     INSERT INTO session_message VALUES ('ses_1', 0, ${AT}), ('ses_1', 1, ${AT + 5000});`,
  ).close();
  write('.opencode/bin/opencode', `#!/bin/sh\n${script}\n`, 0o700);
  return list('opencode')[0];
}

it('lists the sessions of an OpenCode that has not run since version 1', () => {
  database(
    '.local/share/opencode/opencode.db',
    `CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
     CREATE TABLE message (session_id TEXT, time_updated INTEGER);
     CREATE TABLE session_message (session_id TEXT, seq INTEGER, time_updated INTEGER);
     INSERT INTO session VALUES ('ses_1', '/work/repo', ${AT}, ${AT + 1000});
     INSERT INTO message VALUES ('ses_1', ${AT + 5000});`,
  ).close();
  expect(list('opencode')).toMatchObject([
    { sessionId: 'ses_1', changedAt: AT + 5000, cwds: ['/work/repo'] },
  ]);
});

it('fails on an OpenCode layout it does not know', () => {
  database(
    '.local/share/opencode/opencode.db',
    `CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
     CREATE TABLE message (session_id TEXT, time_updated INTEGER);
     CREATE TABLE session_v3 (id TEXT);`,
  ).close();
  expect(() => list('opencode')).toThrow();
});

it('exports an OpenCode session with the installed OpenCode', async () => {
  const contents = JSON.stringify(
    {
      info: { id: 'ses_1', title: 'Fix it', time: { created: AT } },
      messages: [
        { type: 'user', time: { created: AT }, text: `use ${SECRET}` },
      ],
    },
    null,
    2,
  );
  write('export.json', contents);
  const session = opencode(
    `[ "$*" = "session export --standalone ses_1" ] && cat '${home}/export.json'`,
  );
  expect(session?.changedAt).toBe(AT + 5000);
  const result = await read(session);
  expect(result).toMatchObject({
    cwds: ['/work/repo'],
    sourceBytes: contents.length,
    summary: {
      sessionId: 'ses_1',
      title: 'Fix it',
      cwd: '/work/repo',
      turns: 1,
    },
    files: [{ name: 'ses_1.json', contentType: 'application/json' }],
  });
  expect(staged('ses_1.json')).toBe(contents.replace(SECRET, '[REDACTED]'));
  expectNoCapture();
  await expect(read(session, AT + 1)).rejects.toThrow(StartedTooEarly);
});

it('reports a failed OpenCode export as a gap', async () => {
  const failed = read(opencode('echo partial; exit 1'));
  await expect(failed).rejects.toThrow(SessionGap);
  await expect(failed).rejects.toMatchObject({ reason: 'unreadable' });
  expectNoCapture();
});

const CLI = '.gemini/antigravity-cli';

function conversation(): DatabaseSync {
  database(
    `${CLI}/conversation_summaries.db`,
    `CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT);
     INSERT INTO conversation_summaries VALUES ('${ID}', '["file:///work/a%20b"]');`,
  ).close();
  return database(
    `${CLI}/conversations/${ID}.db`,
    `PRAGMA journal_mode = WAL;
     CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload BLOB);
     INSERT INTO steps VALUES (0, CAST('use ${SECRET}' AS BLOB));`,
  );
}

function expectRedactedDatabase(): void {
  const copy = new DatabaseSync(path.join(home, 'staging/conversation.db'));
  const row = copy
    .prepare('SELECT CAST(payload AS TEXT) AS p FROM steps')
    .get();
  copy.close();
  expect(row?.['p']).toBe(`use ${'*'.repeat(SECRET.length)}`);
}

it('reads an Antigravity conversation from its full transcript and database', async () => {
  const open = conversation();
  const logs = `${CLI}/brain/${ID}/.system_generated/logs`;
  const step = (content: string) =>
    `${JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(AT).toISOString(),
      content,
    })}\n`;
  write(`${logs}/transcript.jsonl`, step('short'));
  write(`${logs}/transcript_full.jsonl`, step(`long ${SECRET}`));

  const [session] = list('antigravity');
  const result = await read(session);
  expect(result).toMatchObject({
    cwds: ['/work/a b'],
    summary: { sessionId: ID, turns: 1, cwd: '/work/a b' },
    files: [{ name: `${ID}.jsonl` }, { name: 'conversation.db' }],
  });
  expect(staged(`${ID}.jsonl`)).toBe(step('long [REDACTED]'));
  expectRedactedDatabase();
  expectNoCapture();
  // The agent's own database is untouched.
  expect(
    open.prepare('SELECT CAST(payload AS TEXT) AS p FROM steps').get()?.['p'],
  ).toBe(`use ${SECRET}`);
  open.close();
  fs.rmSync(path.join(home, 'staging'), { recursive: true });
  await expect(
    read({ ...(session as SourceSession), startedAt: undefined }, AT + 1),
  ).rejects.toThrow(StartedTooEarly);
});

it('archives an Antigravity conversation that has only a database', async () => {
  conversation().close();
  const [session] = list('antigravity');
  const result = await read(session);
  expect(result.files).toEqual([
    expect.objectContaining({
      name: 'conversation.db',
      contentType: 'application/vnd.sqlite3',
    }),
  ]);
  expect(result.sourceBytes).toBeGreaterThan(0);
  expectRedactedDatabase();
  // Or it would be uploaded again for ever.
  expect(list('antigravity')[0]?.version).toBe(session?.version);
});

function openclaw(codec = 'br', agent = 'main'): SourceSession | undefined {
  const opened = database(
    `.openclaw/agents/${agent}/agent/openclaw-agent.sqlite`,
    `CREATE TABLE session_nodes (current_session_id TEXT, label TEXT, display_name TEXT);
     CREATE TABLE session_windows (session_id TEXT, session_key TEXT, created_at INTEGER,
       started_at INTEGER, ended_at INTEGER, status TEXT, channel TEXT, spawned_by TEXT, display_name TEXT);
     CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, created_at INTEGER);
     CREATE TABLE trajectory_runtime_events (session_id TEXT, seq INTEGER, event_json TEXT,
       created_at INTEGER, event_payload BLOB, event_codec TEXT);
     INSERT INTO session_windows (session_id, session_key, created_at) VALUES ('s1', 'k', ${AT}), ('empty', 'e', ${AT});
     INSERT INTO transcript_events VALUES
       ('s1', 0, '{"type":"session","cwd":"/work/repo"}', NULL, ${AT}),
       ('s1', 1, '{"type":"message","message":{"role":"user","content":"${SECRET}"}}', NULL, ${AT + 1000});
     INSERT INTO trajectory_runtime_events VALUES
       ('s1', 0, '{"type":"session.started","workspaceDir":"/work/other"}', ${AT}, NULL, NULL);`,
  );
  opened
    .prepare(
      "INSERT INTO trajectory_runtime_events VALUES ('s1', 1, '', ?, ?, ?)",
    )
    .run(
      AT + 2000,
      brotliCompressSync(`{"type":"context.compiled","data":"${SECRET}"}`),
      codec,
    );
  opened.close();
  const sessions = list('openclaw');
  expect(sessions).toHaveLength(1);
  return sessions[0];
}

it('reads an OpenClaw session with its runtime trace', async () => {
  const session = openclaw();
  expect(session).toMatchObject({ sessionId: 's1', changedAt: AT + 2000 });
  const result = await read(session);
  expect(result).toMatchObject({
    cwds: ['/work/repo', '/work/other'],
    summary: { sessionId: 's1', agent: 'openclaw' },
    files: [{ name: 's1.jsonl' }, { name: 'trace.jsonl' }],
  });
  expect(staged('s1.jsonl').split('\n')[2]).toBe(
    '{"type":"message","message":{"role":"user","content":"[REDACTED]"}}',
  );
  expect(staged('trace.jsonl')).toBe(
    '{"type":"session.started","workspaceDir":"/work/other"}\n{"type":"context.compiled","data":"[REDACTED]"}\n',
  );
  expectNoCapture();
});

it('archives neither of two OpenClaw sessions that share an ID', async () => {
  openclaw();
  const shared = openclaw('br', 'other');
  expect(shared).toMatchObject({ sessionId: 's1' });
  await expect(read(shared)).rejects.toMatchObject({ reason: 'duplicate_id' });
  expectNoCapture();
});

it('reports an OpenClaw trace it cannot decode as a gap', async () => {
  await expect(read(openclaw('new'))).rejects.toMatchObject({
    reason: 'unreadable',
  });
});
