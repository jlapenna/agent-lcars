/* eslint-disable vitest/no-import-node-test -- runner-image shell suite and Docker image use node --test without Vitest. */
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  archiveGooseTranscripts,
  incompleteResult,
  transcriptArchiver,
  writeGooseTranscripts,
} from './goose-transcript.mjs';

const RUN_ID = 'work:01ABC/r1';
const MAIN = 'goose-work-01ABC-r1-20261231_1';
const startedAt = new Date('2026-12-31T00:00:00Z');

/** A store with a main session and its subagent, and a `goose` that exports. */
async function fixture(t, sessions = ['20261231_1', '20261231_2']) {
  const root = await mkdtemp(join(tmpdir(), 'goose-transcript-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (sessions.length) {
    await mkdir(join(root, 'data/sessions'), { recursive: true });
    const database = new DatabaseSync(join(root, 'data/sessions/sessions.db'));
    database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at)');
    for (const id of sessions)
      database.prepare('INSERT INTO sessions VALUES (?, 1)').run(id);
    database.close();
  }
  const executable = join(root, 'goose');
  await writeFile(
    executable,
    `#!${process.execPath}
const id = process.argv[process.argv.indexOf('--session-id') + 1];
if (id === 'broken') process.exit(1);
if (id.startsWith('stalled')) { require('node:fs').writeFileSync(process.env.GOOSE_PATH_ROOT + '/' + id, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
else
console.log(JSON.stringify({
  id, name: 'demo', working_dir: '/w', created_at: '2026-12-31T00:00:01Z',
  parent_session_id: id === '20261231_1' ? null : '20261231_1',
  conversation: [{ role: 'user', created: 1798675202, content: [{ type: 'text', text: 'secret-value' }] }],
}));
`,
    { mode: 0o700 },
  );
  return {
    root,
    options: {
      runId: RUN_ID,
      environment: { PATH: process.env.PATH, GOOSE_PATH_ROOT: root },
      workingDirectory: root,
      startedAt,
      executable,
    },
  };
}
async function transcripts(directory) {
  const names = (await readdir(join(directory, 'sessions'))).sort();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name.replace('.jsonl', ''),
        (await readFile(join(directory, 'sessions', name), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ]),
    ),
  );
}

test('exports the main session, its subagent and the failure', async (t) => {
  const { root, options } = await fixture(t);
  await writeGooseTranscripts({
    ...options,
    directory: root,
    failure: { message: 'Goose exited 1', stderr: 'Error: boom' },
  });
  const files = await transcripts(root);
  const child = 'goose-work-01ABC-r1-20261231_2';
  assert.deepEqual(Object.keys(files), [MAIN, child]);
  assert.deepEqual(
    files[MAIN].map((line) => line.type),
    ['goose_session', 'message', 'failure'],
  );
  assert.equal(files[MAIN][0].session.conversation, undefined);
  assert.equal(files[MAIN][1].timestamp, '2026-12-31T00:00:02.000Z');
  assert.equal(files[MAIN][2].stderr, 'Error: boom');
  assert.equal(files[child][0].parentSessionId, MAIN);
  assert.equal(files[child].length, 2);
});

test('keeps stderr beside a returned result', async (t) => {
  const { root, options } = await fixture(t);
  await writeGooseTranscripts({ ...options, directory: root, stderr: 'warn' });
  const files = await transcripts(root);
  assert.equal(files[MAIN].at(-1).type, 'stderr');
  assert.equal(files[MAIN].at(-1).stderr, 'warn');
  assert.equal(files['goose-work-01ABC-r1-20261231_2'].at(-1).type, 'message');
});

test('recognizes a result that LCARS records as a failure', () => {
  const audit = (status) => ({ coverage: { checks: [{ status }] } });
  assert.ok(incompleteResult({ complete: false }));
  assert.ok(incompleteResult(audit('failed')));
  for (const result of [{ complete: true }, audit('complete'), null, 'text'])
    assert.equal(incompleteResult(result), undefined);
});

test('keeps the reason when Goose refuses the recipe before any session', async (t) => {
  const { root, options } = await fixture(t, []);
  await writeGooseTranscripts({
    ...options,
    directory: root,
    failure: { message: 'Goose exited 1', stderr: 'Error: Invalid recipe' },
  });
  const [lines] = Object.values(await transcripts(root));
  assert.equal(lines[0].timestamp, startedAt.toISOString());
  assert.equal(lines[1].stderr, 'Error: Invalid recipe');
});

test('one unreadable session does not lose the others', async (t) => {
  const { root, options } = await fixture(t, ['broken', '20261231_1']);
  await writeGooseTranscripts({ ...options, directory: root });
  assert.deepEqual(Object.keys(await transcripts(root)), [MAIN]);
});

test('a failed main export still carries the failure, above its subagent', async (t) => {
  const { root, options } = await fixture(t, ['broken', '20261231_2']);
  await writeGooseTranscripts({
    ...options,
    directory: root,
    failure: { message: 'Goose exited 1', stderr: 'Error: boom' },
  });
  const files = await transcripts(root);
  assert.deepEqual(
    files[MAIN].map((line) => line.type),
    ['goose_session', 'failure'],
  );
  assert.equal(
    files['goose-work-01ABC-r1-20261231_2'][0].parentSessionId,
    MAIN,
  );
});

test('stalled exports and a stalled uploader share one deadline', async (t) => {
  const { root, options } = await fixture(t, [
    'stalled',
    'stalled-2',
    '20261231_1',
  ]);
  const lifecycle = join(root, 'lifecycle');
  await writeFile(
    lifecycle,
    `#!/bin/sh
trap '' TERM
sh -c 'trap "" TERM; echo $$ > "${root}/uploader"; while :; do sleep 0.1; done' &
wait
`,
    { mode: 0o700 },
  );
  const started = Date.now();
  await archiveGooseTranscripts({
    ...options,
    lifecycle,
    timeoutMs: 1500,
    failure: { message: 'Goose timed out' },
  });
  assert.ok(Date.now() - started < 6000);
  for (const name of ['stalled', 'uploader']) {
    const pid = Number(await readFile(join(root, name), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});

test('hands the transcripts and every secret file to finalize, then removes them', async (t) => {
  const { root, options } = await fixture(t);
  const lifecycle = join(root, 'lifecycle');
  await writeFile(
    lifecycle,
    `#!/bin/sh
{ echo "$1 $RUN_ID"; echo "$LCARS_REDACT_SECRET_FILES"; ls "$GOOSE_TRANSCRIPTS_DIR/sessions"; echo "values $(cat "$LCARS_REDACT_VALUES_FILE")"; echo "$LCARS_REDACT_VALUES_FILE"; echo "$GOOSE_TRANSCRIPTS_DIR"; } > "${root}/seen"
`,
    { mode: 0o700 },
  );
  await archiveGooseTranscripts({
    ...options,
    lifecycle,
    secretFiles: ['/dev/shm/a', '/dev/shm/b'],
    secretValues: { held: ['old-token'], delivered: ['twelve-chars'] },
  });
  const seen = (await readFile(join(root, 'seen'), 'utf8')).trim().split('\n');
  assert.equal(seen[0], `finalize ${RUN_ID}`);
  assert.ok(seen.includes('/dev/shm/a') && seen.includes('/dev/shm/b'));
  assert.ok(seen.includes(`${MAIN}.jsonl`));
  assert.ok(
    seen.includes('values {"held":["old-token"],"delivered":["twelve-chars"]}'),
  );
  await assert.rejects(readFile(seen.at(-2)), { code: 'ENOENT' });
  await assert.rejects(readdir(seen.at(-1)), { code: 'ENOENT' });
});

test('archives once, and again only with an error answer to the result', async () => {
  const answer = Object.assign(new Error('Work API HTTP 500'), {
    httpStatus: 500,
  });
  const run = async (...calls) => {
    const written = [];
    const archive = transcriptArchiver(
      () => ({ stderr: 'warn' }),
      async (options) => written.push(options),
    );
    for (const call of calls) await archive(...call);
    return written.map((options) => options.failure);
  };
  const submission = { beforeSubmission: true };
  const incomplete = { message: 'Recipe coverage incomplete' };
  const submitting = 'Submitting the result failed: Work API HTTP 500';
  assert.deepEqual(await run([undefined, submission], [answer], [answer]), [
    undefined,
    { message: submitting, stderr: 'warn' },
  ]);
  assert.deepEqual(await run([incomplete, submission], [answer], [answer]), [
    incomplete,
    { message: `Recipe coverage incomplete. ${submitting}`, stderr: 'warn' },
  ]);
  // A lost reply says nothing about the result.
  assert.deepEqual(await run([undefined, submission], [new Error('lost')]), [
    undefined,
  ]);
  const failed = { message: 'Goose exited 1' };
  assert.deepEqual(await run([failed], [answer]), [failed]);
});

test('a failed archive never fails the job', async (t) => {
  const { options } = await fixture(t);
  await assert.doesNotReject(
    archiveGooseTranscripts({ ...options, lifecycle: '/nonexistent' }),
  );
});
