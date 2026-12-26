import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

import { agy } from './drive/agy.mjs';
import { claude } from './drive/claude.mjs';
import { codex } from './drive/codex.mjs';
import { opencode } from './drive/opencode.mjs';
import { pi } from './drive/pi.mjs';
import { openRunControl } from './drive/run-control.mjs';

// One provider round through the harness's programmatic mode
// (docs/lifecycle/provider-drive.md#provider-drive). Like the one-shot CLI, it writes
// only the final message to stdout and answers with the round's exit status.
const DRIVERS = { agy, claude, codex, opencode, pi };
/** How long an interrupted turn may take to end before it is terminated. */
const INTERRUPT_GRACE_MS = Number(
  process.env.PROVIDER_INTERRUPT_GRACE_MS ?? 10_000,
);
const TERMINATE_GRACE_MS = Number(
  process.env.PROVIDER_TERMINATE_GRACE_MS ?? 5_000,
);

const [harness, promptFile, command, ...args] = process.argv.slice(2);
const driver = DRIVERS[harness];
if (!driver || !promptFile || !command) process.exit(127);

const child = spawn(command, [...args, ...driver.args], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, ...driver.env },
  // `timeout` signals its whole group; only the driver may stop the harness.
  detached: true,
});
/** JSON that stays one line for harnesses reading with Node's `readline`,
 * which also splits at U+2028 and U+2029. */
const encode = (record) =>
  JSON.stringify(record)
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
const accepted = [];
const session = driver.connect({
  write: (record) => child.stdin.write(`${encode(record)}\n`),
  end: () => child.stdin.end(),
  onAccepted: (id) => accepted.push(control.accept(id)),
  // Structured harness errors only, one line each, written as they arrive: the
  // runner reads provider limits and burned credentials from this file even
  // when the round is interrupted or killed. Without one they are only logged.
  onFailure(text) {
    if (!process.env.PROVIDER_FAILURE_FILE) console.error(text);
    else
      appendFileSync(
        process.env.PROVIDER_FAILURE_FILE,
        `${text.replace(/[\r\n]+/gu, ' ')}\n`,
      );
  },
  // For the correction round, when the harness chooses the session's id.
  onSession(id) {
    if (process.env.PROVIDER_SESSION_FILE)
      writeFileSync(process.env.PROVIDER_SESSION_FILE, `${id}\n`);
  },
  options: {
    effort: process.env.PROVIDER_EFFORT,
    model: process.env.PROVIDER_MODEL,
    resume: process.env.PROVIDER_RESUME_SESSION,
    bypassHookTrust: process.env.PROVIDER_BYPASS_HOOK_TRUST === '1',
  },
});

/** Signals the harness's process group; false when it has no members left. */
function terminate(signal) {
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** The harness can exit before helpers it left in its group. An interrupted
 * round must not leave them working while the run is finalized. */
async function stopRemaining() {
  if (!terminate('SIGTERM')) return;
  const deadline = Date.now() + TERMINATE_GRACE_MS;
  while (Date.now() < deadline) {
    await delay(50);
    if (!terminate(0)) return;
  }
  terminate('SIGKILL');
}

let interrupted = false;
const timers = [];
function interrupt() {
  if (interrupted) return;
  interrupted = true;
  session.interrupt();
  timers.push(
    setTimeout(() => terminate('SIGTERM'), INTERRUPT_GRACE_MS),
    setTimeout(
      () => terminate('SIGKILL'),
      INTERRUPT_GRACE_MS + TERMINATE_GRACE_MS,
    ),
  );
}

const offered = new Set();
const control = openRunControl({
  env: process.env,
  onSteer({ id, text }) {
    // A reconnect offers everything not yet acknowledged again.
    if (interrupted || offered.has(id)) return;
    offered.add(id);
    session.steer(id, text);
  },
  onInterrupt: interrupt,
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  process.on(signal, interrupt);

let spawnFailure;
child.on('spawn', () => {
  session.prompt(readFileSync(promptFile, 'utf8'));
  void control.started();
});
child.on('error', (error) => {
  spawnFailure = error.code === 'ENOENT' ? 127 : 126;
});
// The harness may exit with input still queued; its exit status decides.
child.stdin.on('error', () => undefined);
function receive(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    process.stderr.write(`${line}\n`);
    return;
  }
  session.receive(record);
  if (interrupted && record.type === 'result') session.close();
}
// Not `readline`, for the same reason: it would lose the record.
let partial = '';
child.stdout.setEncoding('utf8').on('data', (chunk) => {
  const lines = `${partial}${chunk}`.split('\n');
  partial = lines.pop();
  for (const line of lines) receive(line);
});
child.on('close', async (code, signal) => {
  if (partial) receive(partial);
  for (const timer of timers) clearTimeout(timer);
  control.close();
  const { completed, message } = session.outcome();
  await Promise.all([
    ...accepted,
    interrupted && child.pid !== undefined && stopRemaining(),
    message &&
      // An interrupted turn's error text is not a final message.
      (completed || !interrupted) &&
      new Promise((done) => process.stdout.write(`${message}\n`, done)),
  ]);
  process.exit(
    spawnFailure ??
      (interrupted
        ? 128 + constants.signals.SIGTERM
        : code !== 0
          ? (code ?? 128 + (constants.signals[signal] ?? 1))
          : completed
            ? 0
            : 1),
  );
});
