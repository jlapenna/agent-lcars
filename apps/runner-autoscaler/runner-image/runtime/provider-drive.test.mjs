/* eslint-disable vitest/no-import-node-test -- required runner-image shell suite runs this test with node --test, matching neighboring image tests. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const drive = new URL('./provider-drive.mjs', import.meta.url).pathname;

// Speaks the subset of Claude Code's stream-json protocol the driver uses.
// Its prompt picks the behavior; `wait` holds a turn open like a long tool.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('node:fs');
const send = (record) => process.stdout.write(JSON.stringify(record) + '\\n');
const result = (text, extra = {}) =>
  send({ type: 'result', subtype: 'success', is_error: false, result: text, ...extra });
let mode;
let steers = 0;
fs.writeFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)));
require('node:readline').createInterface({ input: process.stdin })
  .on('line', (line) => {
    const record = JSON.parse(line);
    if (record.type === 'control_request') {
      if (mode === 'stuck') return;
      send({ type: 'control_response', response: { subtype: 'success' } });
      return send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] });
    }
    if (mode === undefined) {
      mode = record.message.content;
      console.log('not json');
      if (mode === 'finish') result('final answer');
      if (mode === 'limit') result("You've hit your usage limit.", { is_error: true });
      if (mode === 'crash') process.exit(3);
      if (mode === 'helper') {
        // Same process group, no shared stdio, and it ignores SIGTERM.
        const helper = require('node:child_process').spawn(
          process.execPath,
          ['-e', "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.ARGS_LOG, String(process.pid)); setInterval(() => {}, 1000)"],
          { stdio: 'ignore' },
        );
        helper.unref();
      }
      if (mode === 'stuck') process.on('SIGTERM', () => process.exit(0));
      return;
    }
    send({ ...record, isReplay: true });
    steers += 1;
    // Long enough in \`slow\` for the driver to reconnect first.
    setTimeout(() => result('steers ' + steers + ': ' + record.message.content), mode === 'slow' ? 2500 : 0);
  })
  .on('close', () => process.exit(0));
`;

async function fixture(t, onControl = (_req, res) => res.writeHead(404).end()) {
  const dir = await mkdtemp(path.join(tmpdir(), 'provider-drive-'));
  const calls = [];
  const server = createServer((req, res) => {
    if (req.url.endsWith('/control')) return onControl(req, res, calls);
    let body = '';
    req.on('data', (data) => (body += data));
    req.on('end', () => {
      calls.push({
        path: req.url.replace(/^.*%2Fr1/u, ''),
        auth: req.headers.authorization,
        body: JSON.parse(body),
      });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const command = path.join(dir, 'claude');
  await writeFile(command, FAKE_CLAUDE);
  await chmod(command, 0o700);
  const argsLog = path.join(dir, 'args');
  const failures = path.join(dir, 'failures');
  const start = async (prompt, args = []) => {
    const promptFile = path.join(dir, 'prompt');
    await writeFile(promptFile, prompt);
    const child = spawn(
      process.execPath,
      [drive, 'claude', promptFile, command, ...args],
      {
        env: {
          ...process.env,
          ARGS_LOG: argsLog,
          PROVIDER_FAILURE_FILE: failures,
          PROVIDER_INTERRUPT_GRACE_MS: '500',
          PROVIDER_TERMINATE_GRACE_MS: '500',
          LCARS_RUN_ID: 'work:one/r1',
          LCARS_RUN_TOKEN: 'private-token',
          LCARS_CONSOLE_URL: `http://127.0.0.1:${server.address().port}`,
        },
      },
    );
    let stdout = '';
    child.stdout.on('data', (data) => (stdout += data));
    const done = new Promise((resolve) =>
      child.on('close', (code) => resolve({ code, stdout })),
    );
    return { child, done };
  };
  return {
    calls,
    failures: () => readFile(failures, 'utf8').catch(() => ''),
    args: async () => JSON.parse(await readFile(argsLog, 'utf8')),
    run: async (prompt, args) => (await start(prompt, args)).done,
    start,
  };
}

function sse(res, ...frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of frames)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

test('prints only the final message and reports the driven start', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.run('finish', ['--resume', 'session-1']), {
    code: 0,
    stdout: 'final answer\n',
  });
  const args = await f.args();
  assert.deepEqual(args.slice(0, 2), ['--resume', 'session-1']);
  assert.ok(!args.includes('finish'), 'the prompt never enters argv');
  assert.deepEqual(f.calls, [
    {
      path: '/heartbeat',
      auth: 'Bearer private-token',
      body: { providerProcessStarted: true, drive: 'driver' },
    },
  ]);
});

test('keeps provider failures and crashes distinct from success', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.run('limit'), {
    code: 1,
    stdout: "You've hit your usage limit.\n",
  });
  assert.deepEqual(await f.run('crash'), { code: 3, stdout: '' });
  assert.equal(await f.failures(), "You've hit your usage limit.\n");
});

test('delivers a steer once across a reconnect and acknowledges it', async (t) => {
  let connections = 0;
  const f = await fixture(t, (_req, res) => {
    connections += 1;
    // Rate limiting passes; it must not end steering for the round.
    if (connections === 1) return res.writeHead(429).end();
    sse(res, ['steer', { id: 'sub:e1', kind: 'event', text: 'checks passed' }]);
    if (connections === 2) res.end();
  });
  assert.deepEqual(await f.run('slow'), {
    code: 0,
    stdout: 'steers 1: checks passed\n',
  });
  assert.equal(connections, 3);
  assert.deepEqual(
    f.calls.filter((call) => call.path === '/control/ack'),
    [
      {
        path: '/control/ack',
        auth: 'Bearer private-token',
        body: { ids: ['sub:e1'] },
      },
    ],
  );
});

test('keeps records whole that contain Unicode line separators', async (t) => {
  const text = 'checks\u2028passed\u2029';
  const f = await fixture(t, (_req, res) =>
    sse(res, ['steer', { id: 'sub:e1', kind: 'event', text }]),
  );
  assert.deepEqual(await f.run('wait'), {
    code: 0,
    stdout: `steers 1: ${text}\n`,
  });
});

test('stops the turn natively when the Console interrupts the run', async (t) => {
  const f = await fixture(t, (_req, res) =>
    sse(res, ['interrupt', { reason: 'canceled' }]),
  );
  assert.deepEqual(await f.run('wait'), { code: 143, stdout: '' });
});

test('stops the turn natively on SIGTERM', async (t) => {
  const f = await fixture(t);
  const { child, done } = await f.start('wait');
  while (f.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
  child.kill('SIGTERM');
  assert.equal((await done).code, 143);
  assert.equal(await f.failures(), '');
});

test('terminates a harness that ignores the interrupt', async (t) => {
  const f = await fixture(t, (_req, res) =>
    sse(res, ['interrupt', { reason: 'canceled' }]),
  );
  assert.equal((await f.run('stuck')).code, 143);
});

test('leaves nothing of the harness process group running after an interrupt', async (t) => {
  const f = await fixture(t);
  const { child, done } = await f.start('helper');
  let helper;
  while (!Number.isInteger(helper)) {
    await new Promise((r) => setTimeout(r, 10));
    helper = await f.args().catch(() => undefined);
  }
  t.after(() => {
    try {
      process.kill(helper, 'SIGKILL');
    } catch {
      // Already gone, as it should be.
    }
  });
  child.kill('SIGTERM');
  assert.equal((await done).code, 143);
  // Its new parent may take a moment to reap it.
  const running = async () =>
    /^State:\s+[^ZX]/mu.test(
      await readFile(`/proc/${helper}/status`, 'utf8').catch(() => ''),
    );
  for (let i = 0; i < 50 && (await running()); i += 1)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(await running(), false);
});
