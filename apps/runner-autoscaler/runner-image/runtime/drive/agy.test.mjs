/* eslint-disable vitest/no-import-node-test -- required runner-image shell suite runs this test with node --test, matching neighboring image tests. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { agy } from './agy.mjs';

const QUOTA =
  '\n⚠ agent executor error: Error 429, Message: Individual quota reached. Resets in 2h3m4s., Status: RESOURCE_EXHAUSTED\n';

/** A round against a scripted agy: prompts stay open until the test ends them. */
async function round(options = {}) {
  const seen = { accepted: [], failures: [], ended: false, calls: [] };
  const prompts = [];
  const session = agy.connect({
    write(record) {
      seen.calls.push(record);
      const { id, method } = record;
      const reply = (result) => session.receive({ jsonrpc: '2.0', id, result });
      if (method === 'session/prompt') prompts.push({ id, reply });
      else if (id !== undefined && method)
        reply({
          sessionId: 'new',
          models: { currentModelId: 'gemini-4-neon-high' },
        });
    },
    end: () => (seen.ended = true),
    onAccepted: (id) => seen.accepted.push(id),
    onFailure: (text) => seen.failures.push(text),
    onSession: (id) => (seen.session = id),
    options,
  });
  const update = (sessionUpdate, data) =>
    session.receive({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: seen.session, update: { sessionUpdate, ...data } },
    });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await session.prompt('Work.');
  return {
    session,
    seen,
    says: (messageId, text) =>
      update('agent_message_chunk', {
        messageId,
        content: { type: 'text', text },
      }),
    usage: () =>
      update('usage_update', { _meta: { antigravity: { turnUsage: {} } } }),
    async ends(index, stopReason = 'end_turn') {
      prompts[index].reply({ stopReason });
      await settle();
    },
    async refuses(index) {
      const error = { code: -32602, message: 'refused' };
      session.receive({ jsonrpc: '2.0', id: prompts[index].id, error });
      await settle();
    },
  };
}

test('a refused model call fails the round with its quota reset', async () => {
  const r = await round();
  r.says('step-1', 'Reading the issue.');
  r.usage();
  r.says('step-3', QUOTA);
  await r.ends(0);
  assert.equal(r.seen.ended, true);
  assert.deepEqual(r.session.outcome(), { completed: false, message: '' });
  assert.equal(r.seen.failures.length, 1);
  assert.match(
    r.seen.failures[0],
    /^RESOURCE_EXHAUSTED: .*Resets in 2h3m4s\./u,
  );
});

test('a quota stop without the API status is still a quota stop', async () => {
  const r = await round();
  // The whole text agy 1.6.4 printed on 2026-12-27.
  r.says(
    'step-1',
    '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 67h2m18s.\n',
  );
  await r.ends(0);
  assert.deepEqual(r.seen.failures, [
    'RESOURCE_EXHAUSTED: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 67h2m18s.',
  ]);
});

test('a model call refused partway through its answer fails the round', async () => {
  const r = await round();
  r.says('step-1', 'I will start by');
  r.says('step-1', QUOTA);
  await r.ends(0);
  assert.equal(r.session.outcome().completed, false);
  assert.equal(r.seen.failures.length, 1);
});

test('an agent that quotes the same error completes its round', async () => {
  const r = await round();
  r.says('step-1', QUOTA);
  r.usage();
  await r.ends(0);
  assert.deepEqual(r.seen.failures, []);
  assert.deepEqual(r.session.outcome(), {
    completed: true,
    message: QUOTA.trim(),
  });
});

test('the round ends with the newest prompt, and messages are accepted in turn', async () => {
  const r = await round();
  r.session.steer('sub:e1', 'First.');
  await r.ends(0);
  r.usage();
  assert.deepEqual(r.seen.accepted, ['sub:e1']);
  r.session.steer('sub:e2', 'Second.');
  r.usage();
  assert.deepEqual(r.seen.accepted, ['sub:e1']);
  await r.ends(1);
  assert.equal(r.seen.ended, false);
  r.says('step-4', 'All ');
  r.says('step-4', 'done.');
  r.usage();
  assert.deepEqual(r.seen.accepted, ['sub:e1', 'sub:e2']);
  await r.ends(2);
  assert.deepEqual(r.seen.accepted, ['sub:e1', 'sub:e2']);
  assert.equal(r.seen.ended, true);
  assert.deepEqual(r.session.outcome(), {
    completed: true,
    message: 'All done.',
  });
});

test('a message refused after the turn ended by itself is not accepted', async () => {
  const r = await round();
  r.says('step-1', 'Done.');
  r.usage();
  r.session.steer('sub:e1', 'Late.');
  await r.ends(0);
  await r.refuses(1);
  assert.deepEqual(r.seen.accepted, []);
  assert.deepEqual(r.seen.failures, []);
  assert.equal(r.seen.ended, true);
  assert.deepEqual(r.session.outcome(), { completed: true, message: 'Done.' });
});

test('a message is not accepted when the interrupt ends its prompt', async () => {
  const r = await round();
  r.session.steer('sub:e1', 'First.');
  r.session.interrupt();
  await r.ends(0, 'cancelled');
  await r.ends(1, 'cancelled');
  assert.deepEqual(r.seen.accepted, []);
  assert.deepEqual(r.seen.failures, []);
  assert.equal(r.session.outcome().completed, false);
});

test('reports the ID agy chose for a new session', async () => {
  // The runner passes an empty ID when there is nothing to resume.
  assert.equal((await round({ resume: '' })).seen.session, 'new');
});

test('resumes without a replay and applies the review effort', async () => {
  const r = await round({ resume: 'old', effort: 'low' });
  assert.equal(r.seen.session, 'old');
  assert.deepEqual(
    r.seen.calls.slice(1, 3).map(({ method, params }) => [method, params]),
    [
      [
        'session/resume',
        { sessionId: 'old', cwd: process.cwd(), mcpServers: [] },
      ],
      ['session/set_model', { sessionId: 'old', modelId: 'gemini-4-neon-low' }],
    ],
  );
});
