import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const run = promisify(execFile);
const EXPORT_TIMEOUT_MS = 20_000;
// The Pod outlives the longest recipe by five minutes, settlement included.
const FINALIZE_TIMEOUT_MS = 90_000;
const EXPORT_MAX_BYTES = 128 * 1024 * 1024;

/** Every session in Goose's store, a parent before the subagents it started.
 * `goose session list` leaves subagents out, so the IDs come from the store
 * itself; `goose session export` reads each one. */
function sessionIds(root) {
  let database;
  try {
    database = new DatabaseSync(join(root, 'data/sessions/sessions.db'));
    return database
      .prepare('SELECT id FROM sessions ORDER BY created_at, rowid')
      .all()
      .map((row) => row.id);
  } catch {
    // Goose refused the recipe before it created a store.
    return [];
  } finally {
    database?.close();
  }
}

/** Goose numbers sessions per store (`20261231_1`), so only the run makes an
 * ID unique. */
const archivedId = (runId, id) =>
  `goose-${runId.replace(/[^A-Za-z0-9._-]/gu, '-')}-${id}`.slice(0, 128);

/** Writes each session as JSONL: a `goose_session` header, one line for each
 * message exactly as Goose exports it, and in the main session the failure
 * that ended the run. A run without a session still gets a header, so a crash
 * at startup leaves its reason. */
export async function writeGooseTranscripts({
  directory,
  runId,
  environment,
  workingDirectory,
  startedAt,
  failure,
  executable = 'goose',
}) {
  const sessions = [];
  for (const id of sessionIds(environment.GOOSE_PATH_ROOT)) {
    try {
      const { stdout } = await run(
        executable,
        ['session', 'export', '--session-id', id, '--format', 'json'],
        {
          cwd: workingDirectory,
          env: environment,
          timeout: EXPORT_TIMEOUT_MS,
          maxBuffer: EXPORT_MAX_BYTES,
        },
      );
      sessions.push(JSON.parse(stdout));
    } catch {
      console.error('Goose session export failed; it is not archived');
    }
  }
  if (!sessions.length) {
    if (!failure) return;
    sessions.push({ id: 'startup', working_dir: workingDirectory });
  }
  const main = sessions.find((session) => !session.parent_session_id);
  const folder = join(directory, 'sessions');
  await mkdir(folder, { mode: 0o700 });
  for (const { conversation = [], ...session } of sessions) {
    const sessionId = archivedId(runId, session.id);
    const lines = [
      {
        type: 'goose_session',
        version: 1,
        sessionId,
        ...(session.parent_session_id && {
          parentSessionId: archivedId(runId, session.parent_session_id),
        }),
        timestamp: session.created_at ?? startedAt.toISOString(),
        cwd: session.working_dir,
        session,
      },
      ...conversation.map((message) => ({
        type: 'message',
        timestamp: new Date(message.created * 1000).toISOString(),
        message,
      })),
    ];
    if (failure && session.id === main?.id)
      lines.push({
        type: 'failure',
        timestamp: new Date().toISOString(),
        message: failure.message,
        // Private like the rest of the transcript; the run's own message
        // carries only known causes.
        ...(failure.stderr && { stderr: failure.stderr }),
      });
    await writeFile(
      join(folder, `${sessionId}.jsonl`),
      lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
      { mode: 0o600 },
    );
  }
}

/** Archives this run's Goose sessions through the shared finalize pass, which
 * removes the Pod's credentials from them. Call it before settling the run:
 * the Pod may be deleted right after. It never fails the job. */
export async function archiveGooseTranscripts({
  secretFiles = [],
  secretValues = { held: [], delivered: [] },
  lifecycle,
  ...options
}) {
  let directory;
  let secrets;
  try {
    secrets = await mkdtemp('/dev/shm/lcars-redact-');
    const valuesFile = join(secrets, 'values.json');
    await writeFile(valuesFile, JSON.stringify(secretValues), { mode: 0o600 });
    directory = await mkdtemp(join(tmpdir(), 'lcars-goose-transcripts-'));
    await writeGooseTranscripts({ ...options, directory });
    const { stdout, stderr } = await run(lifecycle, ['finalize'], {
      env: {
        ...process.env,
        RUN_ID: options.runId,
        GOOSE_TRANSCRIPTS_DIR: directory,
        LCARS_REDACT_VALUES_FILE: valuesFile,
        LCARS_REDACT_SECRET_FILES: [
          process.env.LCARS_REDACT_SECRET_FILES ?? '',
          ...secretFiles,
        ].join('\n'),
      },
      timeout: FINALIZE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  } catch (error) {
    console.error(
      `Goose transcript was not archived (${error?.killed ? 'timed out' : (error?.code ?? 'error')})`,
    );
  } finally {
    for (const path of [directory, secrets])
      if (path) await rm(path, { recursive: true, force: true });
  }
}
