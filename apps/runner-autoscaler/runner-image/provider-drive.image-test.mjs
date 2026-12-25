// Offline contract: the image's real harness CLIs, run through
// runtime/provider-drive.mjs, take a message during a running tool and stop on
// an interrupt (docs/lifecycle-systems.md#provider-drive). A CLI release that
// changes its protocol must fail publication here. One localhost server stands
// in for both the model provider and the Console; nothing leaves the container.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const driver = new URL('./runtime/provider-drive.mjs', import.meta.url)
  .pathname;
const STEER = 'STEER-REACHED-THE-RUNNING-TURN';
const TOOL_SECONDS = 4;
const RUN_TIMEOUT_MS = 60_000;

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of events)
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};
const usage = { input_tokens: 1, output_tokens: 1 };

/** One entry per driven harness: its command, environment and model API. */
const HARNESSES = {
  claude: {
    command: (session) => [
      process.env.CLAUDE_BIN ?? 'claude',
      '--dangerously-skip-permissions',
      '--session-id',
      session,
    ],
    env: (home, url) => ({
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'test-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      IS_SANDBOX: '1',
    }),
    route: '/v1/messages',
    toolResult: '"tool_result"',
    reply(res, call) {
      sse(res, [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: `msg_${randomUUID()}`,
              type: 'message',
              role: 'assistant',
              model: 'test',
              content: [],
              stop_reason: null,
              usage,
            },
          },
        ],
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 0,
            content_block: call
              ? {
                  type: 'tool_use',
                  id: `toolu_${randomUUID()}`,
                  name: 'Bash',
                  input: {},
                }
              : { type: 'text', text: '' },
          },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: call
              ? {
                  type: 'input_json_delta',
                  partial_json: JSON.stringify({
                    command: `sleep ${TOOL_SECONDS}`,
                    description: 'Hold the turn',
                  }),
                }
              : { type: 'text_delta', text: 'ok' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: call ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 1 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]);
      res.end();
    },
  },
};

async function drive(name, frame) {
  const harness = HARNESSES[name];
  const dir = mkdtempSync(path.join(tmpdir(), `drive-${name}-`));
  const observed = { accepted: [], steeredRequest: false, toolCalls: 0 };
  let control;
  let sent = false;
  const server = createServer((req, res) => {
    if (req.url.endsWith('/control')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      control = res;
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url.endsWith('/heartbeat')) return res.end('{}');
      if (req.url.endsWith('/control/ack')) {
        observed.accepted.push(...JSON.parse(body).ids);
        return res.end('{}');
      }
      if (
        !req.url.startsWith(harness.route) ||
        req.url.includes('count_tokens')
      ) {
        res.writeHead(404);
        return res.end();
      }
      if (body.includes(STEER)) observed.steeredRequest = true;
      // Side requests (titles, summaries) offer no shell tool.
      const call =
        body.includes('"name":"Bash"') && !body.includes(harness.toolResult);
      harness.reply(res, call);
      if (!call || sent) return;
      sent = true;
      observed.toolCalls += 1;
      // The tool sleeps for longer than this, so it is running.
      setTimeout(() => {
        observed.sentAt = Date.now();
        control.write(
          `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
        );
      }, 2_000);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  mkdirSync(path.join(dir, 'work'));
  writeFileSync(path.join(dir, 'prompt'), 'Run the tool, then answer.');
  const child = spawn(
    process.execPath,
    [driver, name, path.join(dir, 'prompt'), ...harness.command(randomUUID())],
    {
      cwd: path.join(dir, 'work'),
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        ...harness.env(dir, url),
        LCARS_RUN_ID: 'work:image-test/r1',
        LCARS_RUN_TOKEN: 'test-token',
        LCARS_CONSOLE_URL: url,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  // SIGTERM lets the driver stop the harness's own process group.
  const timer = setTimeout(() => child.kill('SIGTERM'), RUN_TIMEOUT_MS);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return {
    ...observed,
    code,
    stdout,
    stderr: stderr.slice(-2_000),
    stoppedAfterMs: Date.now() - observed.sentAt,
  };
}

async function check(name) {
  const [steered, stopped] = await Promise.all([
    drive(name, {
      event: 'steer',
      data: { id: 'sub:e1', kind: 'event', text: STEER },
    }),
    drive(name, { event: 'interrupt', data: { reason: 'canceled' } }),
  ]);
  const detail = JSON.stringify({ steered, stopped }, null, 2);
  assert.equal(steered.code, 0, detail);
  assert.equal(steered.stdout, 'ok\n', detail);
  assert.deepEqual(steered.accepted, ['sub:e1'], detail);
  assert.ok(
    steered.steeredRequest,
    `${name} never sent the message on\n${detail}`,
  );
  assert.equal(stopped.code, 143, detail);
  assert.equal(stopped.stdout, '', detail);
  assert.ok(
    stopped.stoppedAfterMs < (TOOL_SECONDS - 2) * 1_000,
    `${name} finished its tool instead of stopping\n${detail}`,
  );
  console.log(`${name}: steer and interrupt OK`);
}

for (const name of Object.keys(HARNESSES)) await check(name);
