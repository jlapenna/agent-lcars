import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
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

import { eraseBigQueryJob, runBigQuery, runBigQueryJob } from './bigquery';

/** Keeps the search index in step with the session archive
 * (docs/transcript-search.md). */

const READ_BYTES = 4 * 1024 * 1024;
/** BigQuery refuses a request over 10 MB, and JSON inside JSON grows. */
const INSERT_BYTES = 3 * 1024 * 1024;
const STATEMENT_TIMEOUT_MS = 120_000;
/** A statement that changes rows reads whole partitions in the worst case. */
const CHANGE_MAX_BYTES = 100e9;
/** How long an attempt may start writes, and then how long the last may take. */
const WRITE_MS = 10 * 60 * 1000;
const LAST_WRITE_MS = 5 * 60 * 1000;
/** When the archive deletes a file, and the table its passages. */
const EXPIRY_MS = 90 * 24 * 60 * 60 * 1000;
const STATE_KEEP_MS = 120 * 24 * 60 * 60 * 1000;

const STATES = 'transcriptIndexFiles';
const stateSchema = z.object({
  /** The latest activity any stored revision had. A file can be replaced by an
   * older copy of itself. */
  latest: z.number(),
  generation: z.string(),
  revision: z.number().int(),
  rows: z.number().int(),
  digest: z.string(),
  /** Saved before rows are written and removed once all are in place. Found
   * here, an attempt stopped part way: what it wrote is not known. */
  attempt: z
    .object({
      id: z.string(),
      jobs: z.number().int(),
      /** Until then the file belongs to this attempt alone. */
      until: z.number(),
    })
    .optional(),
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
  outcome:
    'indexed' | 'ignored' | 'superseded' | 'current' | 'deleted' | 'busy';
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

const limits = {
  maximumBytesBilled: CHANGE_MAX_BYTES,
  timeoutMs: STATEMENT_TIMEOUT_MS,
};

type Attempt = NonNullable<FileState['attempt']>;
const jobsOf = ({ id, jobs }: Pick<Attempt, 'id' | 'jobs'>) =>
  Array.from({ length: jobs }, (_, index) => `transcript-${id}-${index}`);

/** After this, nothing an unfinished attempt started can still write. */
async function endAttempt(state: FileState): Promise<void> {
  if (!state.attempt) return;
  for (const job of jobsOf(state.attempt)) await eraseBigQueryJob(job);
}

interface FileRef {
  session: string;
  file: string;
}

/** Writes or removes the state unless another delivery changed it since it was
 * read. */
async function saveState(
  object: ArchivedObject,
  before: FileState | undefined,
  after: FileState | undefined,
): Promise<void> {
  const ref = stateOf(object.name);
  await ref.firestore.runTransaction(async (transaction) => {
    const now = (await transaction.get(ref)).data();
    if (!isDeepStrictEqual(now && stateSchema.parse(now), before))
      throw new Error('Another delivery changed this file');
    if (after)
      transaction.set(ref, {
        ...after,
        // Longer than any passage it may have to delete.
        expiresAt: new Date(Date.now() + STATE_KEEP_MS),
      });
    else transaction.delete(ref);
  });
}

/** Changes a file's rows while no other delivery may: claims the file, does the
 * work, and then records `after`. */
async function whileClaimed(
  object: ArchivedObject,
  before: FileState | undefined,
  claim: { state: FileState; jobs: number },
  after: FileState | undefined,
  work: (jobs: readonly string[], lastStart: number) => Promise<void>,
): Promise<void> {
  if (before) await endAttempt(before);
  const lastStart = Date.now() + WRITE_MS;
  const attempt: Attempt = {
    id: randomUUID(),
    jobs: claim.jobs,
    until: lastStart + LAST_WRITE_MS,
  };
  const claimed: FileState = { ...claim.state, attempt };
  await saveState(object, before, claimed);
  try {
    await work(jobsOf(attempt), lastStart);
  } catch (error) {
    // Lets the next delivery clean up at once. Without it, that waits.
    await saveState(object, claimed, {
      ...claimed,
      attempt: { ...attempt, until: 0 },
    }).catch(() => undefined);
    throw error;
  }
  await saveState(object, claimed, after);
}

/** Removes all trace of a file that is no longer archived. Done whether or not
 * its state is known, so that a clean-up that failed is repeated. */
async function forget(
  object: ArchivedObject,
  ref: FileRef,
  before: FileState | undefined,
): Promise<IndexResult> {
  const state = before ?? {
    latest: object.time.getTime(),
    generation: '',
    revision: 0,
    rows: 0,
    digest: '',
  };
  await whileClaimed(
    object,
    before,
    { state, jobs: 0 },
    undefined,
    async () => {
      await runBigQuery({
        ...limits,
        sql: 'DELETE FROM passages WHERE session = @session AND file = @file',
        parameters: { ...ref },
      });
    },
  );
  return { outcome: 'deleted' };
}

/** Brings the index in step with one archived file that was stored or deleted.
 * Safe to repeat, and a repeat after a failure also removes what the failed
 * attempt left. */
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
  if (before?.attempt && before.attempt.until > Date.now())
    return { outcome: 'busy' };
  const isOver = (time: number) => Date.now() - time > EXPIRY_MS;
  const isExpired = isOver(object.time.getTime());
  // The table has dropped every passage the file had. Otherwise a newer copy
  // left some, or an unfinished attempt is still to be ended.
  if (isExpired && (!before || (!before.attempt && isOver(before.latest))))
    return { outcome: 'ignored' };
  const version = await storedVersion();
  // A newer file has its own announcement.
  if (version !== undefined && version !== object.generation)
    return { outcome: 'superseded' };
  if (version === undefined || isExpired) return forget(object, ref, before);
  if (before?.generation === version && !before.attempt)
    return { outcome: 'current' };

  const { passages, skippedLines } = await readPassages(object.uri, file);

  // After an unfinished attempt, or when the start of the file changed, the
  // whole file is stored again and everything earlier deleted.
  const kept =
    before &&
    !before.attempt &&
    before.rows <= passages.length &&
    digestOf(passages, before.rows) === before.digest
      ? before
      : undefined;
  const revision = kept?.revision ?? (before?.revision ?? 0) + 1;
  const settled: FileState = {
    latest: Math.max(before?.latest ?? 0, object.time.getTime()),
    generation: object.generation,
    revision,
    rows: passages.length,
    digest: digestOf(passages, passages.length),
  };
  const added = passages.slice(kept?.rows ?? 0);
  const inserts = [...batches(added, object.time)];
  await whileClaimed(
    object,
    before,
    { state: settled, jobs: inserts.length },
    settled,
    async (jobs, lastStart) => {
      // From here on, a delivery about a replacement or a deletion waits for
      // this attempt. One that came before is only noticed here.
      if ((await storedVersion()) !== version)
        throw new Error('The file changed while it was read');
      for (const [index, job] of jobs.entries())
        try {
          if (Date.now() > lastStart) throw new Error('Out of time');
          await runBigQueryJob(job, {
            ...limits,
            sql: INSERT,
            parameters: {
              ...ref,
              revision,
              agent: file.agent,
              place: file.place,
              rows: inserts[index] ?? '[]',
            },
          });
        } finally {
          await eraseBigQueryJob(job);
        }
      if (before && !kept)
        await runBigQuery({
          ...limits,
          sql: 'DELETE FROM passages WHERE session = @session AND file = @file AND revision < @revision',
          parameters: { ...ref, revision },
        });
    },
  );
  return {
    outcome: 'indexed',
    passages: added.length,
    revision,
    skippedLines,
  };
}
