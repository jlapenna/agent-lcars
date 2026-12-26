import { DatabaseSync } from 'node:sqlite';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  exportAntigravityConversation,
  importAntigravityConversation,
} from './antigravity-conversation';

const ID = '54a4d726-d9c7-4b8d-9690-57870d145dc4';
const SECRET = 'fake-runner-credential-value';
const transcript = '{"step_index":0}';

let root: string;
let brainDir: string;
let provider: DatabaseSync;

/** A conversation as Antigravity leaves it: WAL mode, rows not checkpointed. */
function createConversation(id: string, payload: string): DatabaseSync {
  const dir = path.join(root, 'runner', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const database = new DatabaseSync(path.join(dir, `${id}.db`));
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_payload blob, note text);
  `);
  database
    .prepare('INSERT INTO trajectory_meta VALUES (?, ?)')
    .run('trajectory', id);
  database
    .prepare('INSERT INTO steps VALUES (?, ?, ?)')
    .run(0, Buffer.from(payload), 'plain');
  return database;
}

function restoredDir(): string {
  return path.join(root, 'next', 'brain');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conversation-'));
  brainDir = path.join(root, 'runner', 'brain');
});

afterEach(() => {
  if (provider?.isOpen) provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function exportConversation(secrets: string[] = []): string {
  return exportAntigravityConversation({
    brainDir,
    conversationId: ID,
    transcript,
    secrets,
  });
}

describe('Antigravity conversation archive', () => {
  it('restores the conversation, with rows still in the WAL, beside its transcript', () => {
    provider = createConversation(ID, 'hello');
    const file = importAntigravityConversation({
      brainDir: restoredDir(),
      conversationId: ID,
      contents: exportConversation(),
    });

    expect(file).toBe(path.join(root, 'next', 'conversations', `${ID}.db`));
    const restored = new DatabaseSync(file, { readOnly: true });
    const row = restored.prepare('SELECT step_payload FROM steps').get();
    restored.close();
    expect(Buffer.from(row?.['step_payload'] as Uint8Array).toString()).toBe(
      'hello',
    );
    expect(
      fs.readFileSync(
        path.join(restoredDir(), ID, '.system_generated/logs/transcript.jsonl'),
        'utf8',
      ),
    ).toBe(transcript);
  });

  it('overwrites secrets in place, including one that spans database pages', () => {
    const payload = `${'a'.repeat(4000)}${SECRET}`.repeat(4);
    provider = createConversation(ID, payload);
    const contents = exportConversation([SECRET]);
    const database = Buffer.from(JSON.parse(contents).database, 'base64');
    expect(database.includes(SECRET.slice(0, 12))).toBe(false);

    const file = importAntigravityConversation({
      brainDir: restoredDir(),
      conversationId: ID,
      contents,
    });
    const restored = new DatabaseSync(file, { readOnly: true });
    const row = restored.prepare('SELECT step_payload FROM steps').get();
    restored.close();
    expect(Buffer.from(row?.['step_payload'] as Uint8Array).toString()).toBe(
      payload.replaceAll(SECRET, '*'.repeat(SECRET.length)),
    );
  });

  it('has nothing to archive when the conversation has no database', () => {
    expect(() => exportConversation()).toThrow();
  });

  it.each([
    ['is a bare transcript', () => transcript],
    [
      'names another conversation',
      () =>
        JSON.stringify({
          ...JSON.parse(exportConversation()),
          conversationId: 'other',
        }),
    ],
    [
      'holds a file that is not a database',
      () =>
        JSON.stringify({
          conversationId: ID,
          transcript,
          database: Buffer.from('damaged').toString('base64'),
        }),
    ],
    [
      'holds the database of another conversation',
      () => {
        const other = createConversation('other', 'x');
        const { database } = JSON.parse(
          exportAntigravityConversation({
            brainDir,
            conversationId: 'other',
            transcript,
            secrets: [],
          }),
        );
        other.close();
        return JSON.stringify({ conversationId: ID, transcript, database });
      },
    ],
  ])('refuses an archive that %s and leaves no database', (_name, contents) => {
    provider = createConversation(ID, 'hello');
    const archived = contents();
    expect(() =>
      importAntigravityConversation({
        brainDir: restoredDir(),
        conversationId: ID,
        contents: archived,
      }),
    ).toThrow();
    expect(
      fs.existsSync(path.join(root, 'next', 'conversations', `${ID}.db`)),
    ).toBe(false);
  });
});
