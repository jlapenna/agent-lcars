import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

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
const prefix = 'lcars-event/';

/** Codex answered a request with an error: it did not do what was asked. */
export class CodexRefusedError extends Error {}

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
  // Read the native queue before history: a message drained during the
  // lookup can already have moved into a turn. Digest IDs remain identifiable
  // individually after restart, including when redelivery regroups them.
  const queued = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = queuePage.parse(
      await request('thread/queue/list', { threadId, cursor }),
    );
    for (const entry of page.data) observe(entry.clientUserMessageId, queued);
    cursor = page.nextCursor;
  } while (cursor);
  async function readReceipts(after: number) {
    let cursor: string | null = null;
    do {
      const page = turnsPage.parse(
        await request('thread/turns/list', {
          threadId,
          cursor,
          limit: 8,
          itemsView: 'summary',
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
  await readReceipts(since);
  const missing = [...waiting].filter((id) => !queued.has(id));
  const started = Date.now();
  if (missing.length) {
    const needed = new Set(missing);
    const clientUserMessageId =
      prefix +
      [...hashes]
        .filter(([, id]) => needed.has(id))
        .map(([hash]) => hash)
        .join('.');
    const text = await render(missing);
    if (text === undefined) return false;
    try {
      await request('thread/queue/add', {
        threadId,
        clientUserMessageId,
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
  while (waiting.size && Date.now() - started < 45_000) {
    await wait();
    await readReceipts(started);
  }
  return waiting.size === 0;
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
  const deadline = setTimeout(stop, 60_000);
  let sequence = 0;
  const request: Request = async (method, params) => {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const response = await responses.next();
      if (response.done) throw new Error('Codex disconnected');
      const message = JSON.parse(response.value);
      if (message.id !== id) continue;
      if (!('result' in message))
        throw new CodexRefusedError('Codex refused request');
      return message.result;
    }
  };
  try {
    await request('initialize', {
      clientInfo: { name: 'lcars_events', version: '1' },
      capabilities: { experimentalApi: true },
    });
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
