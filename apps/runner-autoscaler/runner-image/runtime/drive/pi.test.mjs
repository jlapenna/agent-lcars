/* eslint-disable vitest/no-import-node-test -- required runner-image shell suite runs this test with node --test, matching neighboring image tests. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { pi } from './pi.mjs';

function round() {
  const seen = { accepted: [], failures: [], ended: false, sent: [] };
  const session = pi.connect({
    write: (record) => seen.sent.push(record),
    end: () => (seen.ended = true),
    onAccepted: (id) => seen.accepted.push(id),
    onFailure: (text) => seen.failures.push(text),
  });
  session.prompt('Work.');
  const user = () =>
    session.receive({ type: 'message_start', message: { role: 'user' } });
  user();
  return {
    session,
    seen,
    user,
    answers: (text, stopReason = 'stop', errorMessage) =>
      session.receive({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stopReason,
          errorMessage,
        },
      }),
    settles: () => session.receive({ type: 'agent_settled' }),
  };
}

test('accepts each message when it joins the conversation', () => {
  const r = round();
  r.session.steer('sub:e1', 'First.');
  r.session.steer('sub:e2', 'Second.');
  r.session.steer('sub:e3', 'Too late.');
  // Queued is not delivered.
  r.session.receive({ type: 'response', id: 'sub:e1', success: true });
  assert.deepEqual(r.seen.accepted, []);
  r.user();
  r.answers('one');
  r.user();
  r.answers('two');
  r.settles();
  assert.deepEqual(r.seen.accepted, ['sub:e1', 'sub:e2']);
  assert.equal(r.seen.ended, true);
  assert.deepEqual(r.session.outcome(), { completed: true, message: 'two' });
});

test('a refused message is not mistaken for the next one', () => {
  const r = round();
  r.session.steer('sub:e1', '/refused');
  r.session.steer('sub:e2', 'Second.');
  r.session.receive({
    type: 'response',
    id: 'sub:e1',
    success: false,
    error: 'not allowed',
  });
  r.user();
  assert.deepEqual(r.seen.accepted, ['sub:e2']);
  assert.deepEqual(r.seen.failures, []);
});

test('a model error fails the round only when no retry recovers it', () => {
  const recovered = round();
  recovered.answers('', 'error', '529 overloaded');
  recovered.answers('done');
  recovered.settles();
  assert.deepEqual(recovered.seen.failures, []);
  assert.equal(recovered.session.outcome().completed, true);

  const failed = round();
  failed.answers('', 'error', '429 quota exceeded');
  failed.settles();
  assert.deepEqual(failed.seen.failures, ['429 quota exceeded']);
  assert.deepEqual(failed.session.outcome(), { completed: false, message: '' });
});

test('a truncated answer is shown but does not complete the round', () => {
  const r = round();
  r.answers('half an ans', 'length');
  r.settles();
  assert.equal(r.seen.failures.length, 1);
  assert.deepEqual(r.session.outcome(), {
    completed: false,
    message: 'half an ans',
  });
});

test('an interrupt drops queued messages before it aborts', () => {
  const r = round();
  r.session.steer('sub:e1', 'First.');
  r.session.interrupt();
  assert.deepEqual(
    r.seen.sent.slice(2).map(({ type }) => type),
    ['clear_queue', 'abort'],
  );
  r.answers('', 'aborted', 'This operation was aborted');
  r.settles();
  assert.deepEqual(r.seen.accepted, []);
  assert.equal(r.session.outcome().completed, false);
});

test('progress text is no answer when the round stops during a tool', () => {
  const r = round();
  r.answers('I will run the tests.', 'toolUse');
  r.session.interrupt();
  assert.deepEqual(r.session.outcome(), { completed: false, message: '' });
});

test('a rejected prompt ends the round', () => {
  const r = round();
  r.session.receive({
    type: 'response',
    id: 'prompt',
    success: false,
    error: 'no model',
  });
  assert.deepEqual(r.seen.failures, ['no model']);
  assert.equal(r.seen.ended, true);
  assert.equal(r.session.outcome().completed, false);
});
