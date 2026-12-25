/* eslint-disable vitest/no-import-node-test -- required runner-image shell suite runs this test with node --test, matching neighboring image tests. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  createLineCapper,
  LINE_MAX_BYTES,
  truncationMarker,
} from './cap-output-lines.mjs';

const wrapper = new URL('./cap-output-lines.mjs', import.meta.url).pathname;

function capture(chunks, maxBytes) {
  const out = [];
  const capper = createLineCapper(
    (data) => out.push(Buffer.from(data)),
    maxBytes,
  );
  for (const chunk of chunks) capper.push(Buffer.from(chunk));
  capper.end();
  return Buffer.concat(out).toString('utf8');
}

function run(script, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      wrapper,
      process.execPath,
      '-e',
      script,
    ]);
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.stdout.on('data', (data) => (stdout = Buffer.concat([stdout, data])));
    child.stderr.on('data', (data) => (stderr = Buffer.concat([stderr, data])));
    options.onSpawn?.(child);
    child.on('close', (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
}

test('passes lines within the budget through unchanged, including a final partial line', () => {
  const exact = 'x'.repeat(LINE_MAX_BYTES);
  assert.equal(
    capture([`a\nb`, `c\n\n${exact}\nlast`]),
    `a\nbc\n\n${exact}\nlast`,
  );
});

test('cuts an oversized line to the budget and reports the omitted bytes', () => {
  const total = 1_064_960;
  const out = capture([
    'before\n',
    'p'.repeat(total - 10),
    'q'.repeat(10),
    '\nafter\n',
  ]);
  const lines = out.split('\n');
  assert.deepEqual([lines[0], lines[2], lines[3]], ['before', 'after', '']);
  assert.ok(Buffer.byteLength(lines[1]) <= LINE_MAX_BYTES);
  const kept = lines[1].indexOf(' …[lcars:');
  assert.equal(lines[1].slice(kept), truncationMarker(total - kept));
  assert.equal(lines[1].slice(0, kept), 'p'.repeat(kept));
});

test('terminates a cut final line and never splits a multi-byte character', () => {
  const out = capture(['é'.repeat(400)], 256);
  assert.ok(Buffer.byteLength(out) <= 256);
  assert.ok(out.endsWith(']\n'));
  assert.ok(!out.includes('\uFFFD'));
  const kept = out.slice(0, out.indexOf(' …[lcars:'));
  assert.match(kept, /^é+$/);
  assert.equal(
    out,
    `${kept}${truncationMarker(800 - Buffer.byteLength(kept))}\n`,
  );
});

test('wrapper caps both streams and preserves the workload exit status', async () => {
  const result = await run(
    `process.stdout.write("ok\\n" + "o".repeat(1 << 20) + "\\nend\\n", () =>
       process.stderr.write("e".repeat(9000) + "\\n", () => process.exit(7)));`,
  );
  assert.equal(result.code, 7);
  const stdout = result.stdout.toString().split('\n');
  assert.equal(stdout.length, 4);
  assert.equal(stdout[0], 'ok');
  assert.match(stdout[1], /^o+ …\[lcars: line truncated, \d+ bytes omitted;/);
  assert.ok(Buffer.byteLength(stdout[1]) <= LINE_MAX_BYTES);
  assert.equal(stdout[2], 'end');
  assert.match(
    result.stderr.toString(),
    /^e+ …\[lcars: line truncated, \d+ bytes omitted;[^\n]*\n$/,
  );
});

test('wrapper forwards SIGTERM so the workload can finish its own shutdown', async () => {
  const result = await run(
    `process.on("SIGTERM", () => { console.log("cleanup"); process.exit(143); });
     console.log("ready"); setInterval(() => {}, 1000);`,
    {
      onSpawn: (child) =>
        child.stdout.once('data', () => child.kill('SIGTERM')),
    },
  );
  assert.equal(result.code, 143);
  assert.equal(result.stdout.toString(), 'ready\ncleanup\n');
});

test('wrapper does not wait on a grandchild that keeps the output pipe open', async () => {
  const started = Date.now();
  const result = await run(
    `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"],
       { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref();
     console.log("done"); process.exit(3);`,
  );
  assert.equal(result.code, 3);
  assert.equal(result.stdout.toString(), 'done\n');
  assert.ok(Date.now() - started < 15_000);
});

test('direct-mode entrypoint caps the runner output and forwards SIGTERM to it', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cap-output-entrypoint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runner = path.join(dir, 'runner.sh');
  await writeFile(
    runner,
    `#!/bin/bash
trap 'echo cleanup; kill $!; exit 143' TERM
head -c 100000 /dev/zero | tr '\\0' x; echo
echo ready
sleep 30 & wait $!
`,
    { mode: 0o700 },
  );
  const entrypoint = new URL('../entrypoint.sh', import.meta.url).pathname;
  const result = await new Promise((resolve) => {
    const child = spawn('bash', [entrypoint], {
      env: {
        ...process.env,
        RUNNER_MODE: 'direct',
        CAP_OUTPUT_NODE: process.execPath,
        CAP_OUTPUT_LINES: wrapper,
        DIRECT_RUNNER: runner,
      },
    });
    let stdout = '';
    child.stdout.on('data', (data) => {
      stdout += data;
      if (stdout.includes('ready\n')) child.kill('SIGTERM');
    });
    child.on('close', (code) => resolve({ code, stdout }));
  });
  assert.equal(result.code, 143);
  const lines = result.stdout.split('\n');
  assert.match(lines[0], /^x+ …\[lcars: line truncated, \d+ bytes omitted;/);
  assert.ok(Buffer.byteLength(lines[0]) <= LINE_MAX_BYTES);
  assert.deepEqual(lines.slice(1), ['ready', 'cleanup', '']);
});
