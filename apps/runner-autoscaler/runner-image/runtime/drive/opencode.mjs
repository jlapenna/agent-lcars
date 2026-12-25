import { randomUUID } from 'node:crypto';

import { events } from './sse.mjs';

const PASSWORD = randomUUID();
const NO_ANSWER =
  'This run has no user to ask. Decide yourself and continue the work.';

/**
 * `opencode serve` on loopback, with a password of its own for each round. It
 * prints its URL on stdout and exits when stdin closes. One execution of one
 * session is the round, with permissions approved as `run --auto` does.
 */
export const opencode = {
  args: ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
  env: { OPENCODE_SERVER_PASSWORD: PASSWORD },
  connect({ end, onAccepted, onFailure, onSession, options }) {
    const waiting = [];
    /** Steers sent but not yet in the session, by inbox ID once known. */
    const undelivered = new Map();
    const delivered = new Set();
    let sending = 0;
    let base;
    let prompt;
    let session;
    let prompted = false;
    let open = true;
    let interrupted = false;
    let status;
    let message = '';

    const api = async (method, path, body) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.ok) return response;
      throw new Error(
        `OpenCode answered ${response.status} to ${method} ${path}: ${(await response.text()).slice(0, 500)}`,
      );
    };
    const close = () => {
      if (!open) return;
      open = false;
      end();
    };
    const fail = (error) => {
      if (!open) return;
      onFailure(error.message);
      close();
    };
    // A message can arrive as the execution ends; it then starts another one,
    // which belongs to this round.
    const closeIfDone = () => {
      if (
        status !== undefined &&
        (status !== 'succeeded' || (sending === 0 && undelivered.size === 0))
      )
        close();
    };
    const interrupt = () =>
      api('POST', `/api/session/${session}/interrupt`).catch(fail);
    const steer = async ({ id, text }) => {
      sending += 1;
      try {
        const response = await api('POST', `/api/session/${session}/prompt`, {
          text,
          delivery: 'steer',
        });
        const inbox = (await response.json()).data.id;
        if (delivered.has(inbox)) onAccepted(id);
        else undelivered.set(inbox, id);
      } catch {
        // Not accepted, so the message keeps waiting for the next run.
      }
      sending -= 1;
      closeIfDone();
    };

    const observe = ({ type, data }) => {
      // Subagents ask on sessions of their own. Nothing else uses this server.
      if (type === 'permission.asked')
        return api(
          'POST',
          `/api/session/${data.sessionID}/permission/${data.id}/reply`,
          { decision: 'once' },
        );
      if (type === 'form.created')
        // Without a message, a cancelled question aborts the turn.
        return api(
          'DELETE',
          `/api/session/${data.form.sessionID}/form/${data.form.id}?message=${encodeURIComponent(NO_ANSWER)}`,
        );
      if (data?.sessionID !== session) return undefined;
      if (type === 'session.inbox.delivered') {
        delivered.add(data.inboxID);
        const id = undelivered.get(data.inboxID);
        if (undelivered.delete(data.inboxID)) onAccepted(id);
      }
      if (type === 'session.text.ended') message = data.text;
      if (type === 'session.execution.started') status = undefined;
      if (type === 'session.execution.failed') onFailure(data.error.message);
      const settled =
        /^session\.execution\.(succeeded|failed|interrupted)$/u.exec(type);
      if (settled) {
        status = settled[1];
        closeIfDone();
      }
      return undefined;
    };

    const start = async () => {
      const stream = await api('GET', '/api/event');
      const [providerID, ...id] = options.model.split('/');
      const model = { providerID, id: id.join('/') };
      if (options.resume) {
        session = options.resume;
        await api('POST', `/api/session/${session}/model`, { model });
      } else {
        const created = await api('POST', '/api/session', {
          location: { directory: process.cwd() },
          model,
        });
        session = (await created.json()).data.id;
      }
      onSession(session);
      void (async () => {
        for await (const { data } of events(stream.body))
          // An approval that no longer applies must not end the round.
          observe(data)?.catch(() => undefined);
        throw new Error('OpenCode closed its event stream during the round');
      })().catch(fail);
      if (interrupted) return close();
      await api('POST', `/api/session/${session}/prompt`, { text: prompt });
      prompted = true;
      if (interrupted) return interrupt();
      for (const entry of waiting.splice(0)) void steer(entry);
    };

    return {
      prompt(text) {
        prompt = text;
      },
      steer(id, text) {
        if (!open) return;
        if (prompted) void steer({ id, text });
        else waiting.push({ id, text });
      },
      interrupt() {
        interrupted = true;
        if (open && prompted) void interrupt();
      },
      receive({ url }) {
        if (!url || base) return;
        base = url;
        start().catch(fail);
      },
      close,
      outcome: () => ({
        completed: status === 'succeeded',
        message: status === 'succeeded' ? message : '',
      }),
    };
  },
};
