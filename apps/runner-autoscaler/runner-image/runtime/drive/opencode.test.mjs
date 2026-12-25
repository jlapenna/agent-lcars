/* eslint-disable vitest/no-import-node-test -- required runner-image shell suite runs this test with node --test, matching neighboring image tests. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { opencode } from './opencode.mjs';

const SESSION = 'ses_1';

/** A round against a scripted server: `onCall` sees each request but the event
 * stream, and may hold its response by returning a promise. */
async function round(t, onCall) {
  let stream;
  const send = (type, data) =>
    stream.write(
      `data: ${JSON.stringify({ type, data: { sessionID: SESSION, ...data } })}\n\n`,
    );
  const server = createServer(async (req, res) => {
    if (req.url === '/api/event') {
      stream = res;
      res.write(': open\n\n');
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = await onCall(
      `${req.method} ${req.url}`,
      body && JSON.parse(body),
      send,
    );
    res.end(JSON.stringify({ data: data ?? { id: SESSION } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const seen = { accepted: [], failures: [], ended: false };
  let ended;
  const end = new Promise((resolve) => (ended = resolve));
  const session = opencode.connect({
    end() {
      seen.ended = true;
      ended();
    },
    onAccepted: (id) => seen.accepted.push(id),
    onFailure: (text) => seen.failures.push(text),
    onSession: () => undefined,
    options: { model: 'fake/test' },
  });
  session.prompt('Work.');
  session.receive({ url: `http://127.0.0.1:${server.address().port}` });
  return { session, seen, end };
}

test('a message sent as the turn ends is worked on in the same round', async (t) => {
  const { session, seen, end } = await round(t, async (call, body, send) => {
    if (!call.endsWith('/prompt')) return undefined;
    if (body.delivery !== 'steer') {
      send('session.execution.started');
      session.steer('sub:e1', 'One more thing.');
      return { id: 'msg_1' };
    }
    // The turn ends before the server answers the message.
    send('session.text.ended', { text: 'first' });
    send('session.execution.succeeded');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(seen.ended, false);
    setTimeout(() => {
      assert.equal(seen.ended, false);
      assert.deepEqual(seen.accepted, []);
      send('session.execution.started');
      send('session.inbox.delivered', { inboxID: 'msg_2' });
      send('session.text.ended', { text: 'second' });
      send('session.execution.succeeded');
    }, 100);
    return { id: 'msg_2' };
  });
  await end;
  assert.deepEqual(seen.accepted, ['sub:e1']);
  assert.deepEqual(session.outcome(), { completed: true, message: 'second' });
});

test('a message the failed turn never took is not accepted', async (t) => {
  const { session, seen, end } = await round(t, (call, body, send) => {
    if (!call.endsWith('/prompt')) return undefined;
    if (body.delivery !== 'steer') {
      send('session.execution.started');
      session.steer('sub:e1', 'One more thing.');
      return { id: 'msg_1' };
    }
    setTimeout(
      () =>
        send('session.execution.failed', { error: { message: 'no model' } }),
      50,
    );
    return { id: 'msg_2' };
  });
  await end;
  assert.deepEqual(seen.accepted, []);
  assert.deepEqual(seen.failures, ['no model']);
  assert.deepEqual(session.outcome(), { completed: false, message: '' });
});

test('approves permissions and declines questions, also for a subagent', async (t) => {
  const calls = [];
  const { end } = await round(t, (call, body, send) => {
    if (call.endsWith('/prompt')) {
      send('permission.asked', { sessionID: 'ses_child', id: 'per_1' });
      send('form.created', { form: { sessionID: 'ses_child', id: 'frm_1' } });
    } else if (call.includes('ses_child')) {
      calls.push([call, body]);
      if (calls.length === 2) send('session.execution.succeeded');
    }
    return undefined;
  });
  await end;
  const approval = calls.find(([call]) => call.startsWith('POST'));
  assert.deepEqual(approval, [
    'POST /api/session/ses_child/permission/per_1/reply',
    { decision: 'once' },
  ]);
  const declined = calls.find(([call]) => call.startsWith('DELETE'));
  // Without a reason, OpenCode aborts the turn.
  assert.match(
    declined[0],
    /^DELETE \/api\/session\/ses_child\/form\/frm_1\?message=.+/u,
  );
});
