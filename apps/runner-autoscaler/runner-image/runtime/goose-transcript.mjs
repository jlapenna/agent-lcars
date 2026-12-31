import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import { subprocess } from './goose-executor.mjs';

const run = promisify(execFile);
const EXPORT_TIMEOUT_MS = 20_000;
// The Pod outlives the longest recipe by five minutes, settlement included.
// All exports share the first part, so the upload always gets the rest.
const ARCHIVE_TIMEOUT_MS = 120_000;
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

/** Why LCARS will record a valid result as a failed run, if it will: the
 * recipe reported that it did not finish. */
export function incompleteResult(result) {
  const checks = result?.coverage?.checks;
  return result?.complete === false ||
    (Array.isArray(checks) &&
      checks.some((check) => check?.status !== 'complete'))
    ? 'Recipe coverage incomplete'
    : undefined;
}

/** Writes each session as JSONL: a `goose_session` header, one line for each
 * message exactly as Goose exports it, and in the main session the failure
 * that ended the run, or Goose's stderr when it returned a result. A run
 * without a session still gets a header, so a crash
 * at startup leaves its reason. */
export async function writeGooseTranscripts({
  directory,
  runId,
  environment,
  workingDirectory,
  startedAt,
  failure,
  stderr,
  executable = 'goose',
  exportBudgetMs = ARCHIVE_TIMEOUT_MS / 2,
}) {
  const exportsEnd = Date.now() + exportBudgetMs;
  const sessions = [];
  const ids = sessionIds(environment.GOOSE_PATH_ROOT);
  for (const id of ids) {
    const remaining = exportsEnd - Date.now();
    if (remaining <= 0) {
      console.error(
        'Goose session exports timed out; the rest is not archived',
      );
      break;
    }
    try {
      const { stdout } = await run(
        executable,
        ['session', 'export', '--session-id', id, '--format', 'json'],
        {
          cwd: workingDirectory,
          env: environment,
          // Not an abort signal, which would not send the kill signal.
          timeout: Math.min(EXPORT_TIMEOUT_MS, remaining),
          killSignal: 'SIGKILL',
          maxBuffer: EXPORT_MAX_BYTES,
        },
      );
      sessions.push(JSON.parse(stdout));
    } catch {
      console.error('Goose session export failed; it is not archived');
    }
  }
  if (!sessions.length && !failure) return;
  let main = sessions.find((session) => !session.parent_session_id);
  if (failure && !main) {
    // The main session was never created or could not be exported: a header
    // under its ID still carries the failure.
    const exported = new Set(sessions.map((session) => session.id));
    const orphan = sessions.find(
      (session) => !exported.has(session.parent_session_id),
    );
    main = {
      id: orphan?.parent_session_id ?? ids[0] ?? 'startup',
      working_dir: workingDirectory,
    };
    sessions.unshift(main);
  }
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
    if (!failure && stderr && session.id === main?.id)
      lines.push({
        type: 'stderr',
        timestamp: new Date().toISOString(),
        stderr,
      });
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
  timeoutMs = ARCHIVE_TIMEOUT_MS,
  ...options
}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  let directory;
  let secrets;
  try {
    secrets = await mkdtemp('/dev/shm/lcars-redact-');
    const valuesFile = join(secrets, 'values.json');
    await writeFile(valuesFile, JSON.stringify(secretValues), { mode: 0o600 });
    directory = await mkdtemp(join(tmpdir(), 'lcars-goose-transcripts-'));
    await writeGooseTranscripts({
      ...options,
      directory,
      exportBudgetMs: timeoutMs / 2,
    });
    // The deadline stops the whole process group, uploader included.
    const stdout = await subprocess(lifecycle, ['finalize'], {
      label: 'Transcript finalize',
      signal: deadline,
      onStderr: (tail) => process.stderr.write(tail),
      environment: {
        ...process.env,
        RUN_ID: options.runId,
        GOOSE_TRANSCRIPTS_DIR: directory,
        LCARS_REDACT_VALUES_FILE: valuesFile,
        LCARS_REDACT_SECRET_FILES: [
          process.env.LCARS_REDACT_SECRET_FILES ?? '',
          ...secretFiles,
        ].join('\n'),
      },
    });
    process.stdout.write(stdout);
  } catch (error) {
    console.error(
      `Goose transcript was not archived (${deadline.aborted ? 'timed out' : (error?.code ?? 'error')})`,
    );
  } finally {
    for (const path of [directory, secrets])
      if (path) await rm(path, { recursive: true, force: true });
  }
}

/** Archives a run once, before it settles. The exception is a run archived
 * with a result still to be submitted: when the Work API answers that with an
 * error (one with `httpStatus`), the run is archived again with the answer, in
 * what is left of the same time. The answer does not say whether the run
 * settled, because LCARS can fail after recording the result. */
export function transcriptArchiver(options, write = archiveGooseTranscripts) {
  let submitted;
  let done = false;
  let timeoutMs = ARCHIVE_TIMEOUT_MS;
  return async (failure, { beforeSubmission = false } = {}) => {
    const answered = submitted && failure?.httpStatus !== undefined;
    if (done || (submitted && !answered) || timeoutMs <= 0) return;
    done = !beforeSubmission;
    const { stderr, ...rest } = options();
    const started = Date.now();
    await write({
      ...rest,
      stderr,
      failure: answered
        ? {
            message: [
              submitted.reason,
              `Submitting the result failed: ${failure.message}`,
            ]
              .filter(Boolean)
              .join('. '),
            stderr,
          }
        : failure,
      timeoutMs,
    });
    timeoutMs -= Date.now() - started;
    if (beforeSubmission) submitted = { reason: failure?.message };
  };
}
