import 'server-only';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type IndexedFile,
  indexedFile,
  outputPassages,
  parseTranscriptTimelineChunk,
  passageReader,
  type TranscriptPageParseState,
  type TranscriptPassage,
} from '@agent-lcars/telemetry';
import {
  fetchSessionTranscript,
  fetchSessionTranscriptByteRange,
  MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
  openTranscriptFile,
} from '@agent-lcars/telemetry/server';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { runBigQuery } from './bigquery';

/** Keeps the search index in step with the session archive
 * (docs/transcript-search.md). */

const READ_BYTES = 4 * 1024 * 1024;
/** BigQuery refuses a request over 10 MB, and JSON inside JSON grows. */
const INSERT_BYTES = 3 * 1024 * 1024;
const STATEMENT_TIMEOUT_MS = 120_000;
/** A statement that changes rows reads whole partitions in the worst case. */
const CHANGE_MAX_BYTES = 100e9;
const STATE_KEEP_MS = 120 * 24 * 60 * 60 * 1000;

const STATES = 'transcriptIndexFiles';
const stateSchema = z.object({
  session: z.string(),
  generation: z.string(),
  revision: z.number().int(),
  rows: z.number().int(),
  digest: z.string(),
  /** Set before rows are written and cleared once they are all in place. Found
   * set, an attempt stopped part way: what it wrote is not known. */
  isUnsettled: z.boolean(),
});
type FileState = z.infer<typeof stateSchema>;

let firestore: Firestore | undefined;
const states = () =>
  (firestore ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  })).collection(STATES);
const stateOf = (name: string) =>
  states().doc(createHash('sha256').update(name).digest('hex'));

export interface ArchivedObject {
  name: string;
  uri: string;
  generation: string;
  /** The session's last activity. */
  time: Date;
}

export interface IndexResult {
  outcome: 'indexed' | 'ignored' | 'superseded' | 'current' | 'deleted';
  passages?: number;
  revision?: number;
  skippedLines?: number;
}

async function readPassages(uri: string, file: IndexedFile) {
  if (file.content === 'output')
    return {
      passages: outputPassages(
        await fetchSessionTranscript(uri, MAX_RUNNER_TRANSCRIPT_LINE_BYTES),
        file.subagent,
      ),
      skippedLines: 0,
    };
  const read = passageReader({ subagent: file.subagent });
  const passages: TranscriptPassage[] = [];
  let skippedLines = 0;
  let offset = 0;
  let initialState: TranscriptPageParseState | undefined;
  for (let eof = false; !eof;) {
    // An OpenCode export is one JSON value, which only parses whole.
    const range =
      file.agent === 'opencode'
        ? {
            chunk: Buffer.from(
              await fetchSessionTranscript(
                uri,
                MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
              ),
            ),
            eof: true,
          }
        : await fetchSessionTranscriptByteRange(uri, {
            startOffset: offset,
            maxBytes: READ_BYTES,
            maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
          });
    eof = range.eof;
    if ('skippedOversizedLine' in range && range.skippedOversizedLine) {
      skippedLines += 1;
      offset = range.skippedOversizedLine.nextOffset;
      continue;
    }
    const page = parseTranscriptTimelineChunk(range.chunk, {
      startOffset: offset,
      eof,
      agent: file.agent,
      initialState,
    });
    for (const passage of read(page.events)) passages.push(passage);
    if (!eof && page.nextOffset <= offset)
      throw new Error('Transcript page did not advance');
    offset = page.nextOffset;
    initialState = page.nextState;
  }
  return { passages, skippedLines };
}

/** A digest of the first `count` passages. Times are left out: a passage
 * without one borrows the file's, which moves with each upload. */
function digestOf(passages: readonly TranscriptPassage[], count: number) {
  const hash = createHash('sha256');
  for (const { at: _at, ...passage } of passages.slice(0, count))
    hash.update(JSON.stringify(passage)).update('\n');
  return hash.digest('hex');
}

function* batches(passages: readonly TranscriptPassage[], fileTime: Date) {
  let rows: string[] = [];
  let bytes = 0;
  for (const passage of passages) {
    // A clock ahead of the archive's must not make a passage outlive the file.
    const at =
      passage.at && Date.parse(passage.at) < fileTime.getTime()
        ? passage.at
        : fileTime.toISOString();
    const row = JSON.stringify({ ...passage, at });
    const size = Buffer.byteLength(row);
    if (rows.length > 0 && bytes + size > INSERT_BYTES) {
      yield `[${rows.join(',')}]`;
      rows = [];
      bytes = 0;
    }
    rows.push(row);
    bytes += size;
  }
  if (rows.length > 0) yield `[${rows.join(',')}]`;
}

const INSERT = `INSERT INTO passages
  (session, file, revision, position, part, time, agent, place, subagent, kind, tool, call, text)
SELECT @session, @file, @revision,
  INT64(r.position), INT64(r.part), TIMESTAMP(STRING(r.at)), @agent, @place,
  BOOL(r.subagent), STRING(r.kind), JSON_VALUE(r.tool), JSON_VALUE(r.call),
  STRING(r.text)
FROM UNNEST(JSON_QUERY_ARRAY(PARSE_JSON(@rows))) r`;

const change = (sql: string, parameters: Record<string, string | number>) =>
  runBigQuery({
    sql,
    parameters,
    maximumBytesBilled: CHANGE_MAX_BYTES,
    timeoutMs: STATEMENT_TIMEOUT_MS,
  });

const deleteThrough = (file: FileRef, revision: number) =>
  change(
    'DELETE FROM passages WHERE session = @session AND file = @file AND revision <= @revision',
    { ...file, revision },
  );

interface FileRef {
  session: string;
  file: string;
}

class ConflictError extends Error {
  override name = 'TranscriptIndexConflict';
}

/** Writes the state unless another delivery changed it since it was read. */
async function saveState(
  object: ArchivedObject,
  before: FileState | undefined,
  after: FileState,
): Promise<void> {
  const ref = stateOf(object.name);
  await ref.firestore.runTransaction(async (transaction) => {
    const now = (await transaction.get(ref)).data();
    if (!isDeepStrictEqual(now && stateSchema.parse(now), before))
      throw new ConflictError('Another delivery changed this file');
    transaction.set(ref, {
      ...after,
      expiresAt: new Date(object.time.getTime() + STATE_KEEP_MS),
    });
  });
}

/** Removes all trace of a file that is no longer archived. */
async function forget(file: FileRef, state: FileState): Promise<IndexResult> {
  await deleteThrough(file, state.revision);
  await stateOf(file.file).delete();
  return { outcome: 'deleted' };
}

/** Adds what is new in one archived file. Safe to repeat, and a repeat after a
 * failure also removes what the failed attempt left. */
export async function indexArchivedObject(
  object: ArchivedObject,
): Promise<IndexResult> {
  const file = indexedFile(object.name);
  if (!file) return { outcome: 'ignored' };
  const ref = { session: file.session, file: object.name };
  const storedVersion = async () =>
    (await openTranscriptFile(object.uri))?.version;

  const stored = (await stateOf(object.name).get()).data();
  const before = stored && stateSchema.parse(stored);
  let version = await storedVersion();
  if (version === undefined && before) return forget(ref, before);
  // A newer file has its own announcement.
  if (version !== object.generation) return { outcome: 'superseded' };
  if (before?.generation === version && !before.isUnsettled)
    return { outcome: 'current' };

  const { passages, skippedLines } = await readPassages(object.uri, file);
  version = await storedVersion();
  if (version === undefined && before) return forget(ref, before);
  if (version !== object.generation) return { outcome: 'superseded' };

  // After an unfinished attempt, or when the start of the file changed, the
  // whole file is stored again and everything earlier deleted.
  const kept =
    before &&
    !before.isUnsettled &&
    before.rows <= passages.length &&
    digestOf(passages, before.rows) === before.digest
      ? before
      : undefined;
  const revision = kept?.revision ?? (before?.revision ?? 0) + 1;
  const writing: FileState = {
    session: file.session,
    generation: before?.generation ?? '',
    revision,
    rows: kept?.rows ?? 0,
    digest: kept?.digest ?? '',
    isUnsettled: true,
  };
  await saveState(object, before, writing);

  const added = passages.slice(writing.rows);
  for (const rows of batches(added, object.time))
    await change(INSERT, {
      ...ref,
      revision,
      agent: file.agent,
      place: file.place,
      rows,
    });
  if (before && !kept) await deleteThrough(ref, revision - 1);
  const settled: FileState = {
    ...writing,
    generation: object.generation,
    rows: passages.length,
    digest: digestOf(passages, passages.length),
    isUnsettled: false,
  };
  try {
    await saveState(object, writing, settled);
  } catch (error) {
    // The session was deleted, or another delivery took over with a later
    // revision. Neither wants these rows.
    if (error instanceof ConflictError) await deleteThrough(ref, revision);
    throw error;
  }
  if ((await storedVersion()) === undefined) return forget(ref, settled);
  return {
    outcome: 'indexed',
    passages: added.length,
    revision,
    skippedLines,
  };
}

/** Deletes the passages of a session, or of one subagent. */
export async function deleteSessionPassages(sessionId: string): Promise<void> {
  const [session = sessionId, child] = sessionId.split('--subagent--');
  await change(
    `DELETE FROM passages WHERE session = @session${child ? ' AND STRPOS(file, @child) > 0' : ''}`,
    { session, ...(child && { child }) },
  );
  if (child) return;
  const { docs } = await states().where('session', '==', session).get();
  await Promise.all(docs.map((doc) => doc.ref.delete()));
}
