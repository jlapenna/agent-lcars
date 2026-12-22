/* eslint-disable vitest/no-import-node-test -- runner helper contracts execute with node --test. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  fetchAndMaterializeJobSecrets,
  formatShellExports,
} from './harness-job-secrets.mjs';

test('formatShellExports safely single-quotes values', () => {
  const rendered = formatShellExports({
    OUTLINE_AGENT_API_KEY: "abc'def",
    LCARS_JOB_SECRET_FILES_DIR: '/dev/shm/dir',
  });
  assert.equal(
    rendered,
    "export OUTLINE_AGENT_API_KEY='abc'\\''def'\nexport LCARS_JOB_SECRET_FILES_DIR='/dev/shm/dir'\n",
  );
});

test('fetchAndMaterializeJobSecrets writes 0600 files and env.sh', async () => {
  const secretDir = await mkdtemp(join(tmpdir(), 'harness-job-secrets-'));
  try {
    const envFile = await fetchAndMaterializeJobSecrets({
      secretDir,
      consoleUrl: 'https://console.example.test',
      runId: 'run-123',
      runToken: 'tok-abc',
      fetchImpl: async (url, init) => {
        assert.equal(
          url,
          'https://console.example.test/api/work/v1/runs/run-123/job-secrets',
        );
        assert.equal(init.headers.Authorization, 'Bearer tok-abc');
        return new Response(
          JSON.stringify({
            environment: { OUTLINE_AGENT_API_KEY: 'secret-outline-key' },
            files: { 'garage-rclone': '[garage]\ntype = s3\n' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);
    const envContent = await readFile(envFile, 'utf8');
    assert.match(
      envContent,
      /export OUTLINE_AGENT_API_KEY='secret-outline-key'/,
    );
    assert.match(
      envContent,
      new RegExp(
        `export LCARS_JOB_SECRET_FILES_DIR='${join(secretDir, 'files')}'`,
      ),
    );
    const rclonePath = join(secretDir, 'files', 'garage-rclone');
    assert.equal((await stat(rclonePath)).mode & 0o777, 0o600);
    assert.equal(await readFile(rclonePath, 'utf8'), '[garage]\ntype = s3\n');
    const redactPath = join(secretDir, 'redact-env.json');
    assert.equal((await stat(redactPath)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(redactPath, 'utf8')), {
      OUTLINE_AGENT_API_KEY: 'secret-outline-key',
    });
  } finally {
    await rm(secretDir, { recursive: true, force: true });
  }
});

test('fetchAndMaterializeJobSecrets throws on non-2xx response', async () => {
  const secretDir = await mkdtemp(join(tmpdir(), 'harness-job-secrets-'));
  try {
    await assert.rejects(
      fetchAndMaterializeJobSecrets({
        secretDir,
        consoleUrl: 'https://console.example.test',
        runId: 'run-123',
        runToken: 'tok-abc',
        fetchImpl: async () => new Response('refused', { status: 409 }),
      }),
      /Job secrets HTTP 409/,
    );
  } finally {
    await rm(secretDir, { recursive: true, force: true });
  }
});
