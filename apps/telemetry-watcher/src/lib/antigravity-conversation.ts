import { DatabaseSync } from 'node:sqlite';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';

import { redactSecretBytes, redactSecrets } from './runner-secrets';

/** The largest conversation seen on a workstation was 11 MB. */
const MAX_DATABASE_BYTES = 32 * 1024 * 1024;

const archive = z.object({
  conversationId: z.string(),
  transcript: z.string(),
  /** Base64 of the SQLite file. */
  database: z.string(),
});

/** Antigravity keeps `conversations/` beside `brain/`. */
function databasePath(brainDir: string, conversationId: string): string {
  return path.join(
    path.dirname(brainDir),
    'conversations',
    `${conversationId}.db`,
  );
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const filler = (match: string) => '*'.repeat(match.length);

/** Values are protobuf messages, which record the length of each string, so
 * a secret is overwritten in place rather than replaced by a marker. */
function redactValue(
  value: unknown,
  secrets: readonly string[],
): string | Uint8Array | undefined {
  if (typeof value === 'string') {
    const redacted = redactSecrets(value, secrets, filler);
    return redacted === value ? undefined : redacted;
  }
  if (!(value instanceof Uint8Array)) return undefined;
  const redacted = redactSecretBytes(value, secrets, filler);
  return redacted.equals(value) ? undefined : redacted;
}

/** Overwrites the secrets in a copy of a conversation database, which still
 * opens afterwards. */
export function redactDatabase(file: string, secrets: readonly string[]): void {
  const database = new DatabaseSync(file);
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const { name } of tables) {
      const table = quoted(String(name));
      for (const column of database
        .prepare(`PRAGMA table_info(${table})`)
        .all()) {
        const field = quoted(String(column['name']));
        const rows = database.prepare(
          `SELECT rowid AS id FROM ${table} WHERE typeof(${field}) IN ('blob', 'text')`,
        );
        rows.setReadBigInts(true);
        // One value at a time: together they can be the whole database.
        const read = database.prepare(
          `SELECT ${field} AS value FROM ${table} WHERE rowid = ?`,
        );
        const update = database.prepare(
          `UPDATE ${table} SET ${field} = ? WHERE rowid = ?`,
        );
        for (const { id } of rows.all()) {
          const redacted = redactValue(
            read.get(id as bigint)?.['value'],
            secrets,
          );
          if (redacted !== undefined) update.run(redacted, id as bigint);
        }
      }
    }
    // Rewrites the file, so no replaced value survives in a free page.
    database.exec('VACUUM');
  } finally {
    database.close();
  }
}

/** Copies one consistent state, including what is still in the WAL file. */
export function snapshotAntigravityDatabase(file: string, copy: string): void {
  const source = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    source.prepare('VACUUM INTO ?').run(copy);
  } finally {
    source.close();
  }
}

/**
 * Archives what Antigravity needs to resume one conversation: its transcript
 * and a redacted snapshot of its own database, never the login or another
 * conversation. Call it only after the provider has exited. Throws when the
 * database is missing, unreadable or too large.
 */
export function exportAntigravityConversation(options: {
  brainDir: string;
  conversationId: string;
  /** Already redacted. */
  transcript: string;
  secrets: readonly string[];
}): string {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-'));
  const copy = path.join(scratch, 'conversation.db');
  try {
    snapshotAntigravityDatabase(
      databasePath(options.brainDir, options.conversationId),
      copy,
    );
    if (fs.statSync(copy).size > MAX_DATABASE_BYTES)
      throw new Error('Antigravity conversation database is too large');
    redactDatabase(copy, options.secrets);
    return JSON.stringify({
      conversationId: options.conversationId,
      transcript: options.transcript,
      database: fs.readFileSync(copy).toString('base64'),
    } satisfies z.infer<typeof archive>);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function holdsConversation(file: string, conversationId: string): boolean {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const check = database.prepare('PRAGMA quick_check').get();
    return (
      check?.['quick_check'] === 'ok' &&
      database
        .prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id = ?')
        .get(conversationId) !== undefined
    );
  } finally {
    database.close();
  }
}

/**
 * Restores an archive made by {@link exportAntigravityConversation} and
 * returns the database path. Throws, leaving no database behind, unless the
 * archive holds exactly the requested conversation.
 */
export function importAntigravityConversation(options: {
  brainDir: string;
  conversationId: string;
  contents: string;
}): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(options.contents);
  } catch {
    // Parse errors can contain private transcript text.
  }
  const saved = archive.safeParse(parsed).data;
  if (saved?.conversationId !== options.conversationId)
    throw new Error('Archive does not hold the requested conversation');
  const file = databasePath(options.brainDir, options.conversationId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, Buffer.from(saved.database, 'base64'), {
      mode: 0o600,
    });
    if (!holdsConversation(file, options.conversationId))
      throw new Error('Archived database does not hold the conversation');
    const logs = path.join(
      options.brainDir,
      options.conversationId,
      '.system_generated',
      'logs',
    );
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), saved.transcript);
    return file;
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}
