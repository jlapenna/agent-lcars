/**
 * Attaches sessions to the host's events agent, which sends their event
 * notices over the open stream (docs/event-subscriptions.md, "Attached
 * sessions"). The Pi extension carries a copy of this file, so it imports
 * only Node modules, under names nothing else uses.
 *
 * Sockets and timers are unreferenced: an attached session exits as before.
 */
import * as noticeHttp from 'node:http';

const NOTICE_RETRY_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const NOTICE_MEMORY = 256;
// Shared by every copy of the plugin this process sets up.
const noticeSessions = new Map();

function noticeSocketPath() {
  const events =
    process.env.LCARS_EVENTS_SOCKET ||
    `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`}/agent-lcars/events.sock`;
  return `${events.slice(0, events.lastIndexOf('/'))}/notices.sock`;
}

function noticePost(path, body, onResponse = (response) => response.resume()) {
  const request = noticeHttp.request(
    {
      socketPath: noticeSocketPath(),
      path,
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'application/json' },
    },
    onResponse,
  );
  request.on('socket', (socket) => socket.unref?.());
  request.on('error', () => undefined);
  request.end(JSON.stringify(body));
  return request;
}

function connectNotices(sessionId, session) {
  clearTimeout(session.timer);
  session.timer = undefined;
  session.connected = true;
  let end;
  let closed = false;
  const onClose = () => {
    if (closed) return;
    closed = true;
    session.connected = false;
    if (noticeSessions.get(sessionId) !== session || end === 'replaced') return;
    if (end === 'rotate') {
      session.tries = 0;
      connectNotices(sessionId, session);
    } else if (session.tries < NOTICE_RETRY_MS.length) {
      session.timer = setTimeout(
        () => connectNotices(sessionId, session),
        NOTICE_RETRY_MS[session.tries++],
      );
      session.timer.unref?.();
    }
  };
  const request = noticePost(
    '/attach',
    {
      sessionId,
      client: session.client,
      runtime: session.runtime,
      state: session.state,
      delivered: session.delivered,
      submitted: [...session.submitted],
    },
    (response) => {
      if (response.statusCode === 200) session.tries = 0;
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const frame = JSON.parse(line);
          if (frame.end) {
            end = frame.end;
            continue;
          }
          for (const id of frame.ids) session.submitted.add(id);
          Promise.resolve()
            .then(() => session.submit(frame))
            .catch(() => settleNotices(sessionId, frame.ids, false));
        }
      });
      response.on('error', () => undefined);
      response.on('close', onClose);
    },
  );
  request.on('error', onClose);
}

/** Reports what the session is doing, and attaches it when it is not.
 *  `submit({ ids, text })` hands a notice to the harness; `settleNotices`
 *  must follow once it entered the conversation. */
export function attachNotices(runtime, sessionId, state, submit) {
  if (process.env.LCARS_RUN_ID) return;
  let session = noticeSessions.get(sessionId);
  if (!session) {
    session = {
      client: globalThis.crypto.randomUUID(),
      runtime,
      submit,
      delivered: [],
      submitted: new Set(),
    };
    noticeSessions.set(sessionId, session);
  }
  const changed = session.state !== state;
  session.state = state;
  session.tries = 0;
  if (!session.connected) connectNotices(sessionId, session);
  else if (changed)
    noticePost('/state', { sessionId, client: session.client, state });
}

export function noticesAttached(sessionId) {
  return noticeSessions.has(sessionId);
}

/** `ok` says the notices entered the conversation, not that they are queued. */
export function settleNotices(sessionId, ids, ok) {
  const session = noticeSessions.get(sessionId);
  if (!session) return;
  for (const id of ids) session.submitted.delete(id);
  if (ok) {
    session.delivered = [...session.delivered, ...ids].slice(-NOTICE_MEMORY);
  }
  noticePost('/ack', { sessionId, client: session.client, ids, ok });
}

export function detachNotices(sessionId) {
  const session = noticeSessions.get(sessionId);
  if (!session) return;
  noticeSessions.delete(sessionId);
  clearTimeout(session.timer);
  noticePost('/detach', { sessionId, client: session.client });
}
