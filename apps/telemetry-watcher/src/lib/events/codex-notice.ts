import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';
import { z } from 'zod';

import { codexThreadId } from './codex-target';

type Request = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;
const queuePage = z.object({
  data: z.array(z.object({ clientUserMessageId: z.string() })),
  nextCursor: z.string().nullable().default(null),
});
const turnsPage = z.object({
  data: z.array(
    z.object({
      startedAt: z.number().nullish(),
      items: z.array(
        z.object({
          type: z.string(),
          clientId: z.string().nullish(),
        }),
      ),
    }),
  ),
  nextCursor: z.string().nullable().default(null),
});
const threadRead = z.object({
  thread: z.object({
    status: z.object({
      type: z.string(),
      activeFlags: z.array(z.string()).default([]),
    }),
  }),
});
const latestTurn = z.object({
  data: z.array(z.object({ id: z.string(), status: z.string() })),
});
const prefix = 'lcars-event/';
/** Bounds one attempt against either app server. */
const ATTEMPT_MS = 60_000;
const RECEIPT_WAIT_MS = 45_000;

const clientHandshake = {
  clientInfo: { name: 'lcars_events', version: '1' },
  capabilities: { experimentalApi: true },
};

/** Codex answered a request with an error: it did not do what was asked. */
export class CodexRefusedError extends Error {
  constructor(readonly method: string) {
    super(`Codex refused ${method}`);
  }
}

/**
 * How far one attempt to hand Codex its messages got:
 *
 * - `confirmed`: every message has its user-message receipt.
 * - `queued`: Codex holds them, and no receipt was seen in time.
 * - `declined`: `render` declined, so nothing was submitted.
 * - `refused`: Codex refused to queue them.
 * - `unknown`: the queue request failed where its effect cannot be told.
 * - `unavailable`: Codex or its queue could not be read; nothing was
 *   submitted.
 */
export type CodexSubmission =
  'confirmed' | 'queued' | 'declined' | 'refused' | 'unknown' | 'unavailable';

/** Finds deliveries in a thread by the client message ID they were sent with.
 * Digest IDs stay identifiable individually after a restart, including when
 * redelivery regroups them. */
function trackReceipts(
  request: Request,
  threadId: string,
  deliveryIds: readonly string[],
) {
  const hashes = new Map(
    deliveryIds.map((id) => [
      createHash('sha256').update(id).digest('hex'),
      id,
    ]),
  );
  const waiting = new Set(deliveryIds);
  function observe(clientId: string | null | undefined, found: Set<string>) {
    if (!clientId?.startsWith(prefix)) return;
    for (const hash of clientId.slice(prefix.length).split('.')) {
      const id = hashes.get(hash);
      if (id) found.add(id);
    }
  }
  /** `summary` leaves out messages steered into a turn; `full` has them. */
  async function readReceipts(after: number, itemsView: 'summary' | 'full') {
    let cursor: string | null = null;
    do {
      const page = turnsPage.parse(
        await request('thread/turns/list', {
          threadId,
          cursor,
          limit: 8,
          itemsView,
          sortDirection: 'desc',
        }),
      );
      const found = new Set<string>();
      for (const turn of page.data) {
        for (const item of turn.items)
          if (item.type === 'userMessage') observe(item.clientId, found);
      }
      for (const id of found) waiting.delete(id);
      const oldest = page.data.at(-1)?.startedAt;
      if (
        !waiting.size ||
        (oldest != null && oldest < Math.floor(after / 1000) - 60)
      )
        return;
      cursor = page.nextCursor;
    } while (cursor);
  }
  const clientMessageId = (ids: readonly string[]) => {
    const needed = new Set(ids);
    return (
      prefix +
      [...hashes]
        .filter(([, id]) => needed.has(id))
        .map(([hash]) => hash)
        .join('.')
    );
  };
  return { waiting, observe, readReceipts, clientMessageId };
}

export async function deliverCodexNotice(
  request: Request,
  threadId: string,
  deliveryIds: string[],
  since: number,
  render: (ids: readonly string[]) => Promise<string | undefined> | string,
  wait = () => delay(1000),
  /** Told what the queue request came to, and when Codex holds every id. */
  reached?: (state: 'queued' | 'refused' | 'unknown') => void,
): Promise<boolean> {
  const { waiting, observe, readReceipts, clientMessageId } = trackReceipts(
    request,
    threadId,
    deliveryIds,
  );
  // Read the native queue before history: a message drained during the
  // lookup can already have moved into a turn.
  const queued = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = queuePage.parse(
      await request('thread/queue/list', { threadId, cursor }),
    );
    for (const entry of page.data) observe(entry.clientUserMessageId, queued);
    cursor = page.nextCursor;
  } while (cursor);
  // An earlier attempt can have steered the message into a turn.
  await readReceipts(since, 'full');
  const missing = [...waiting].filter((id) => !queued.has(id));
  const started = Date.now();
  if (missing.length) {
    const text = await render(missing);
    if (text === undefined) return false;
    try {
      await request('thread/queue/add', {
        threadId,
        clientUserMessageId: clientMessageId(missing),
        input: [{ type: 'text', text }],
      });
    } catch (error) {
      reached?.(error instanceof CodexRefusedError ? 'refused' : 'unknown');
      throw error;
    }
  }
  reached?.('queued');
  // Queued is not delivered. Require the intended thread's user-message
  // receipt, even if the process restarted after submitting the queue entry.
  while (waiting.size && Date.now() - started < RECEIPT_WAIT_MS) {
    await wait();
    await readReceipts(started, 'summary');
  }
  return waiting.size === 0;
}

/**
 * What came of adding a notice to a running Codex turn:
 *
 * - `delivered`: every message has its user-message receipt.
 * - `unconfirmed`: Codex may hold it, and no receipt was seen in time.
 * - `declined`: `render` declined, so nothing was submitted.
 * - `unavailable`: no turn here could take it, and nothing was submitted.
 */
export type CodexSteer =
  'delivered' | 'unconfirmed' | 'declined' | 'unavailable';

/** Adds the messages to the turn the thread is running now. `request` must
 * reach the app server that holds the thread. */
export async function steerCodexNotice(
  request: Request,
  threadId: string,
  deliveryIds: readonly string[],
  since: number,
  render: (ids: readonly string[]) => string | undefined,
  wait = () => delay(1000),
): Promise<CodexSteer> {
  const status = async () =>
    threadRead.parse(await request('thread/read', { threadId })).thread.status;
  if ((await status()).type !== 'active') return 'unavailable';
  const { waiting, readReceipts, clientMessageId } = trackReceipts(
    request,
    threadId,
    deliveryIds,
  );
  await readReceipts(since, 'full');
  if (!waiting.size) return 'delivered';
  const [turn] = latestTurn.parse(
    await request('thread/turns/list', {
      threadId,
      limit: 1,
      itemsView: 'notLoaded',
      sortDirection: 'desc',
    }),
  ).data;
  if (turn?.status !== 'inProgress') return 'unavailable';
  // Reading history takes time, and a prompt can have opened meanwhile. Its
  // flags say the turn waits on a person, so the notice waits too.
  const now = await status();
  if (now.type !== 'active' || now.activeFlags.length) return 'unavailable';
  const missing = [...waiting];
  const text = render(missing);
  if (text === undefined) return 'declined';
  const started = Date.now();
  try {
    await request('turn/steer', {
      threadId,
      expectedTurnId: turn.id,
      clientUserMessageId: clientMessageId(missing),
      input: [{ type: 'text', text }],
    });
    while (waiting.size && Date.now() - started < RECEIPT_WAIT_MS) {
      await wait();
      await readReceipts(started, 'full');
    }
  } catch (error) {
    // Only steering itself can be refused with nothing submitted; a read
    // that fails afterwards leaves the message where Codex put it.
    return error instanceof CodexRefusedError && error.method === 'turn/steer'
      ? 'unavailable'
      : 'unconfirmed';
  }
  return waiting.size ? 'unconfirmed' : 'delivered';
}

/** Where the app-server daemon listens, whether or not it runs. */
export function codexDaemonSocket(env: NodeJS.ProcessEnv, home: string) {
  return path.join(
    env['CODEX_HOME'] || path.join(home, '.codex'),
    'app-server-control/app-server-control.sock',
  );
}

/** {@link steerCodexNotice} through the host's app-server daemon. It neither
 * starts the daemon nor resumes a thread, and ignores what the daemon asks
 * its clients. */
export async function steerThroughDaemon(
  socketPath: string,
  threadId: string,
  ids: readonly string[],
  since: number,
  render: (ids: readonly string[]) => string | undefined,
): Promise<CodexSteer> {
  if (!codexThreadId.test(threadId)) return 'unavailable';
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, {
    perMessageDeflate: false,
  });
  const pending = new Map<
    number,
    { method: string; resolve(value: unknown): void; reject(e: Error): void }
  >();
  let closed = false;
  const fail = () => {
    closed = true;
    for (const { reject } of pending.values())
      reject(new Error('Codex disconnected'));
    pending.clear();
  };
  const deadline = setTimeout(() => socket.terminate(), ATTEMPT_MS);
  socket.on('close', fail);
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    // A request from the daemon has a method too, and an ID of its own.
    if (message.method !== undefined) return;
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if ('result' in message) call.resolve(message.result);
    else call.reject(new CodexRefusedError(call.method));
  });
  let sequence = 0;
  const request: Request = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Codex disconnected'));
      const id = ++sequence;
      pending.set(id, { method, resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      // Stays attached: a later error is followed by `close`.
      socket.on('error', reject);
    });
    await request('initialize', clientHandshake);
    socket.send('{"method":"initialized"}');
    return await steerCodexNotice(request, threadId, ids, since, render);
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(deadline);
    socket.terminate();
  }
}

// A short-lived local stdio client uses Codex's own thread store. It never
// starts/resumes a thread or selects a session by name.
export async function sendCodexNotice(
  binary: string,
  threadId: string,
  ids: string[],
  since: number,
  render: (ids: readonly string[]) => Promise<string | undefined> | string,
  reached?: (state: 'queued' | 'refused' | 'unknown') => void,
): Promise<boolean> {
  if (!codexThreadId.test(threadId)) return false;
  const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  const stop = () => {
    child.kill('SIGKILL');
    lines.close();
  };
  child.on('error', stop);
  child.stdin.on('error', stop);
  const deadline = setTimeout(stop, ATTEMPT_MS);
  let sequence = 0;
  const request: Request = async (method, params) => {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const response = await responses.next();
      if (response.done) throw new Error('Codex disconnected');
      const message = JSON.parse(response.value);
      if (message.id !== id) continue;
      if (!('result' in message)) throw new CodexRefusedError(method);
      return message.result;
    }
  };
  try {
    await request('initialize', clientHandshake);
    child.stdin.write('{"method":"initialized"}\n');
    return await deliverCodexNotice(
      request,
      threadId,
      ids,
      since,
      render,
      undefined,
      reached,
    );
  } catch {
    return false;
  } finally {
    clearTimeout(deadline);
    stop();
  }
}

/** {@link sendCodexNotice} for a caller that must tell a message Codex
 * holds from one it refused or never saw. */
export async function submitCodexNotice(
  binary: string,
  threadId: string,
  ids: string[],
  since: number,
  render: (ids: readonly string[]) => Promise<string | undefined> | string,
  send = sendCodexNotice,
): Promise<CodexSubmission> {
  let state: CodexSubmission = 'unavailable';
  const confirmed = await send(
    binary,
    threadId,
    ids,
    since,
    async (missing) => {
      const text = await render(missing);
      if (text === undefined) state = 'declined';
      return text;
    },
    (reached) => {
      state = reached;
    },
  );
  return confirmed ? 'confirmed' : state;
}
