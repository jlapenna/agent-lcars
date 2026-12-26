import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  type FirestoreStore,
  isLive,
  type OrchestratorStore,
  RUN_ID_MAX_LENGTH,
  runControl,
  runRecoveryDeadline,
} from '@agent-lcars/orchestrator';

import { runTokenMatches } from './run-token';

/** Ends each stream well before the hosting request timeout, so the platform
 * never kills one; the driver reconnects and reads the current state again. */
export const RUN_CONTROL_STREAM_LIFETIME_MS = 4 * 60 * 1000;

const encoder = new TextEncoder();

function frame(event: 'steer' | 'interrupt', data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function unauthorized(): Response {
  return Response.json(
    { error: 'Invalid or expired run token' },
    { status: 401, headers: { 'Cache-Control': 'no-store' } },
  );
}

/**
 * Server-sent instructions for the worker holding a run
 * (docs/lifecycle/provider-drive.md#control-stream). The run token authenticates it.
 * Unlike the other run routes, a token whose run already settled still gets
 * its `interrupt`, so a driver that reconnects late stops its harness.
 */
export async function runControlStream(
  request: Request,
  input: {
    /** The path segment as received; run ids contain `/`. */
    encodedRunId: string;
    bearerToken: string | undefined;
    store: Pick<OrchestratorStore, 'readRun' | 'readRunWithTask'>;
    watchRun: FirestoreStore['watchRun'];
    now: () => Date;
  },
): Promise<Response> {
  const { store } = input;
  let runId: string;
  try {
    runId = decodeURIComponent(input.encodedRunId);
  } catch {
    return unauthorized();
  }
  // Before any read: Firestore throws on an oversized document id.
  if (input.bearerToken === undefined || runId.length > RUN_ID_MAX_LENGTH)
    return unauthorized();
  const run = await store.readRun(runId);
  const claimFingerprint = run?.queue?.tokenHash;
  if (
    run === undefined ||
    claimFingerprint === undefined ||
    !runTokenMatches(input.bearerToken, claimFingerprint) ||
    (isLive(run.state) &&
      Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) <=
        input.now().getTime())
  )
    return unauthorized();

  const sent = new Set<string>();
  let closed = false;
  let unwatch: (() => void) | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    unwatch?.();
    clearTimeout(lifetime);
    request.signal.removeEventListener('abort', close);
    try {
      controller?.close();
    } catch {
      // The client already disconnected.
    }
  };
  const fail = (error: unknown) => {
    if (closed) return;
    logger.error('agent-lcars: run control stream failed', { runId, error });
    close();
  };

  const send = async () => {
    // One snapshot: an acknowledgement moves a message from the task to the
    // run, and reading them apart could offer more than the run may accept.
    const current = await store.readRunWithTask(runId);
    if (current === undefined) return close();
    if (closed) return;
    const control = runControl(current.task, current.run, claimFingerprint);
    if ('interrupt' in control) {
      controller?.enqueue(frame('interrupt', { reason: control.interrupt }));
      return close();
    }
    for (const steer of control.steers) {
      if (sent.has(steer.id)) continue;
      sent.add(steer.id);
      controller?.enqueue(frame('steer', steer));
    }
  };

  // One read at a time; changes that arrive during it cause one more.
  let sending = false;
  let changed = false;
  const onChange = () => {
    changed = true;
    if (sending) return;
    sending = true;
    void (async () => {
      try {
        while (changed && !closed) {
          changed = false;
          await send();
        }
      } catch (error) {
        fail(error);
      } finally {
        sending = false;
      }
    })();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      if (request.signal.aborted) return close();
      request.signal.addEventListener('abort', close);
      // Sends the headers through any buffering proxy at once.
      controller.enqueue(encoder.encode(': connected\n\n'));
      lifetime = setTimeout(close, RUN_CONTROL_STREAM_LIFETIME_MS);
      unwatch = input.watchRun(run, onChange, fail);
    },
    cancel: close,
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
