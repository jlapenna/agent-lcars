/* eslint-disable vitest/no-import-node-test -- installed native runtime contract */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { codexJobAuth } from './codex-job-auth.mjs';

test('recipe provider restore/persist retains exact generation and erases its private auth home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-job-auth-'));
  const environment = {};
  const bytes = Buffer.from('{"tokens":{"access_token":"fixture-only"}}');
  const calls = [];
  try {
    const auth = await codexJobAuth({
      root,
      environment,
      signal: new AbortController().signal,
      request: async (method, body) => {
        calls.push({ method, body });
        return Response.json(
          method === 'GET'
            ? {
                generation: '7',
                sha256: createHash('sha256').update(bytes).digest('hex'),
                authBase64: bytes.toString('base64'),
              }
            : { status: 'unchanged' },
        );
      },
    });
    const file = join(environment.CODEX_HOME, 'auth.json');
    assert.deepEqual(await readFile(file), bytes);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(environment.REPO_SKILL_EVALS_RUNNER, 'codex');
    await auth.persist();
    assert.equal(calls[1].body.generation, '7');
    assert.equal(calls[1].body.authBase64, bytes.toString('base64'));
    await assert.rejects(auth.persist(), /already attempted/);
    await auth.close();
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal(environment.CODEX_HOME, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const conflicts of [0, 1]) {
  const attempt = conflicts ? 'the heartbeat retry' : 'the first attempt';
  test(`a lost save response on ${attempt} stops persistence`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-job-auth-'));
    const environment = {};
    const bytes = Buffer.from('{}');
    let writes = 0;
    try {
      const auth = await codexJobAuth({
        root,
        environment,
        retryDelayMs: 0,
        signal: new AbortController().signal,
        request: async (method) => {
          if (method === 'PUT') {
            writes++;
            if (writes <= conflicts)
              return Response.json(
                { message: 'Credential operation pending recovery' },
                { status: 409 },
              );
            throw Error('lost response');
          }
          return Response.json({
            generation: '9',
            sha256: createHash('sha256').update(bytes).digest('hex'),
            authBase64: bytes.toString('base64'),
          });
        },
      });
      await assert.rejects(auth.persist(), /lost response/);
      await assert.rejects(auth.persist(), /already attempted/);
      assert.equal(writes, conflicts + 1);
      await auth.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('a save refused by a heartbeat reservation is repeated unchanged, and no other refusal is', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-job-auth-'));
  const bytes = Buffer.from('{}');
  const save = async (message) => {
    const bodies = [];
    const auth = await codexJobAuth({
      root,
      environment: {},
      retryDelayMs: 0,
      signal: new AbortController().signal,
      request: async (method, body) => {
        if (method === 'GET')
          return Response.json({
            generation: '9',
            sha256: createHash('sha256').update(bytes).digest('hex'),
            authBase64: bytes.toString('base64'),
          });
        bodies.push(body);
        return bodies.length === 1
          ? Response.json({ message }, { status: 409 })
          : Response.json({ status: 'updated' });
      },
    });
    const result = await auth.persist().then(
      () => 'saved',
      () => 'refused',
    );
    await auth.close();
    return { result, bodies };
  };
  try {
    const reserved = await save('Credential operation pending recovery');
    assert.equal(reserved.result, 'saved');
    assert.equal(reserved.bodies.length, 2);
    assert.deepEqual(reserved.bodies[0], reserved.bodies[1]);
    const conflict = await save('Credential generation changed');
    assert.equal(conflict.result, 'refused');
    assert.equal(conflict.bodies.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
