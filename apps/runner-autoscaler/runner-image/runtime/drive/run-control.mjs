import { setTimeout as delay } from 'node:timers/promises';

const RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 60_000;

/** Parses server-sent events from a response body. */
async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const fields = {};
      for (const line of buffer.slice(0, end).split('\n')) {
        const match = /^(event|data): ?(.*)$/su.exec(line);
        if (match) fields[match[1]] = match[2];
      }
      buffer = buffer.slice(end + 2);
      if (fields.event && fields.data)
        yield { event: fields.event, data: JSON.parse(fields.data) };
    }
  }
}

/**
 * The worker's side of the control stream
 * (docs/lifecycle-systems.md#control-stream). Every failure here leaves the
 * run working without steering; none reaches the provider round.
 */
export function openRunControl({ env, onSteer, onInterrupt }) {
  const { LCARS_RUN_ID, LCARS_RUN_TOKEN, LCARS_CONSOLE_URL } = env;
  const closing = new AbortController();
  if (!LCARS_RUN_ID || !LCARS_RUN_TOKEN || !LCARS_CONSOLE_URL)
    return {
      started: () => Promise.resolve(),
      accept: () => Promise.resolve(),
      close: () => undefined,
    };
  const base = `${LCARS_CONSOLE_URL}/api/work/v1/runs/${encodeURIComponent(LCARS_RUN_ID)}`;
  const request = (path, body, signal) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${LCARS_RUN_TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal,
    });
  const post = async (path, body) => {
    try {
      const response = await request(path, body, AbortSignal.timeout(5_000));
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  };

  const listen = async () => {
    let wait = RECONNECT_MS;
    while (!closing.signal.aborted) {
      try {
        const response = await request('/control', undefined, closing.signal);
        if (!response.ok) {
          await response.body?.cancel();
          // Refused, or a Console without this route: no later attempt with
          // the same token can succeed. 408 and 429 pass.
          if (response.status < 500 && ![408, 429].includes(response.status))
            return;
          throw new Error('control stream unavailable');
        }
        wait = RECONNECT_MS;
        for await (const { event, data } of events(response.body)) {
          if (event === 'steer') onSteer(data);
          if (event === 'interrupt') return onInterrupt(data.reason);
        }
      } catch {
        if (closing.signal.aborted) return;
        wait = Math.min(wait * 2, MAX_RECONNECT_MS);
      }
      // The server ends every stream after a few minutes.
      await delay(wait, undefined, { signal: closing.signal }).catch(
        () => undefined,
      );
    }
  };

  return {
    /** Reports the provider start, then listens for as long as it runs. */
    async started() {
      await post('/heartbeat', {
        providerProcessStarted: true,
        drive: 'driver',
      });
      await listen();
    },
    /** Best effort: an unreported acceptance is offered again to the next
     * run, which the contract allows. */
    async accept(id) {
      if (!(await post('/control/ack', { ids: [id] })))
        await post('/control/ack', { ids: [id] });
    },
    close: () => closing.abort(),
  };
}
