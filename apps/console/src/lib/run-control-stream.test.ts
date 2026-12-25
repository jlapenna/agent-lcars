import {
  decidedRun,
  isRefusal,
  MAX_ACCEPTED_STEERS,
  MemoryStore,
  Orchestrator,
} from '@agent-lcars/orchestrator';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RUN_CONTROL_STREAM_LIFETIME_MS,
  runControlStream,
} from './run-control-stream';
import { hashRunToken, mintRunToken } from './run-token';

const WORK = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
const NOW = '2026-11-25T12:00:00.000Z';

async function working() {
  const memory = new MemoryStore();
  const orchestrator = new Orchestrator(memory, { now: () => NOW });
  const requested = await orchestrator.request({
    taskId: WORK,
    requestId: 'req-1',
    pipeline: 'claude',
    work: { spec: { title: 'stream test work' } },
    params: { mode: 'implement' },
  });
  if (isRefusal(requested)) throw new Error(requested.reason);
  const { runId } = decidedRun(requested);
  const token = mintRunToken();
  const hash = hashRunToken(token);
  await memory.enqueueRun({ runId, now: NOW });
  await orchestrator.confirmDispatch(runId);
  await memory.claimQueuedRun({
    pipelines: ['claude'],
    now: NOW,
    claimedBy: 'runner-1',
    claimedBySubject: 'google:executor',
    tokenHash: hash,
  });
  await orchestrator.renew(runId, hash, true, undefined, undefined, 'driver');
  let notify = () => undefined as void;
  let failWatch = (_error: Error) => undefined as void;
  const unwatch = vi.fn();
  const watchRun = vi.fn(
    (_run: unknown, onChange: () => void, onError: (error: Error) => void) => {
      notify = onChange;
      failWatch = onError;
      onChange();
      return unwatch;
    },
  );
  const abort = new AbortController();
  const open = (bearerToken: string | undefined = token, now = NOW) =>
    runControlStream(
      new Request('http://console/control', { signal: abort.signal }),
      {
        encodedRunId: encodeURIComponent(runId),
        bearerToken,
        store: memory,
        watchRun,
        now: () => new Date(now),
      },
    );
  return {
    memory,
    orchestrator,
    runId,
    hash,
    watchRun,
    unwatch,
    abort,
    open,
    change: () => notify(),
    failWatch: () => failWatch(new Error('listener lost')),
    event: (id: string) =>
      orchestrator.queueEventResume(WORK, {
        deliveryId: id,
        notice: `notice ${id}`,
      }),
  };
}

function reader(response: Response) {
  const source = response.body!.getReader();
  const decoder = new TextDecoder();
  return async () => {
    const { value, done } = await source.read();
    return done ? undefined : decoder.decode(value);
  };
}

describe('runControlStream', () => {
  afterEach(() => vi.useRealTimers());

  it('refuses a wrong, missing or expired token without listening', async () => {
    const f = await working();
    expect((await f.open(mintRunToken())).status).toBe(401);
    expect((await f.open('')).status).toBe(401);
    expect((await f.open(undefined, '2027-01-01T00:00:00.000Z')).status).toBe(
      401,
    );
    expect(f.watchRun).not.toHaveBeenCalled();
  });

  it('refuses an anonymous or oversized request before reading the store', async () => {
    const readRun = vi.fn();
    const refuse = async (encodedRunId: string, bearerToken?: string) =>
      (
        await runControlStream(new Request('http://console/control'), {
          encodedRunId,
          bearerToken,
          store: { readRun, readRunWithTask: vi.fn() },
          watchRun: vi.fn(),
          now: () => new Date(NOW),
        })
      ).status;
    expect(await refuse('run')).toBe(401);
    expect(await refuse('a'.repeat(2_000), mintRunToken())).toBe(401);
    expect(readRun).not.toHaveBeenCalled();
  });

  it('sends each waiting message once, then the interrupt, then ends', async () => {
    const f = await working();
    await f.event('e1');
    const read = reader(await f.open());
    expect(await read()).toBe(': connected\n\n');
    expect(await read()).toBe(
      'event: steer\ndata: {"id":"e1","kind":"event","text":"notice e1"}\n\n',
    );

    await f.event('e2');
    f.change();
    expect(await read()).toContain('"id":"e2"');

    await f.orchestrator.cancel(f.runId);
    f.change();
    expect(await read()).toBe(
      'event: interrupt\ndata: {"reason":"canceled"}\n\n',
    );
    expect(await read()).toBeUndefined();
    expect(f.unwatch).toHaveBeenCalledOnce();
  });

  it('repeats an unacknowledged message to a new connection only', async () => {
    const f = await working();
    await f.event('e1');
    const first = reader(await f.open());
    await first();
    expect(await first()).toContain('"id":"e1"');
    const second = reader(await f.open());
    await second();
    expect(await second()).toContain('"id":"e1"');

    await f.orchestrator.acceptSteers(f.runId, f.hash, ['e1']);
    await f.event('e2');
    const third = reader(await f.open());
    await third();
    expect(await third()).toContain('"id":"e2"');
  });

  it('offers nothing more when the last acknowledgement lands mid-refresh', async () => {
    const f = await working();
    const ids = Array.from(
      { length: MAX_ACCEPTED_STEERS },
      (_, index) => `e${index}`,
    );
    for (const id of ids) {
      await f.event(id);
      if (id !== ids.at(-1))
        await f.orchestrator.acceptSteers(f.runId, f.hash, [id]);
    }
    const read = reader(await f.open());
    await read();
    expect(await read()).toContain(`"id":"${ids.at(-1)}"`);

    // The acknowledgement commits between any two reads of this refresh.
    await f.event('ninth');
    for (const method of ['readRun', 'readRunWithTask'] as const) {
      const original = f.memory[method].bind(f.memory);
      vi.spyOn(f.memory, method).mockImplementationOnce(async (runId) => {
        const found = await original(runId);
        await f.orchestrator.acceptSteers(f.runId, f.hash, ids);
        return found as never;
      });
    }
    f.change();
    await vi.waitFor(() =>
      expect(f.memory.readRunWithTask).toHaveBeenCalledOnce(),
    );
    // Let that refresh finish before the run ends.
    await new Promise((resolve) => setImmediate(resolve));
    await f.orchestrator.cancel(f.runId);
    f.change();
    expect(await read()).toContain('event: interrupt');
  });

  it('tells a late reconnect that its run already settled', async () => {
    const f = await working();
    await f.orchestrator.cancel(f.runId);
    const response = await f.open();
    expect(response.status).toBe(200);
    const read = reader(response);
    await read();
    expect(await read()).toContain('"reason":"canceled"');
  });

  it('ends on a failed listener, a disconnect and its lifetime', async () => {
    const failed = await working();
    const afterFailure = reader(await failed.open());
    await afterFailure();
    failed.failWatch();
    expect(await afterFailure()).toBeUndefined();

    const left = await working();
    await left.open();
    left.abort.abort();
    expect(left.unwatch).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    const old = await working();
    const afterLifetime = reader(await old.open());
    await afterLifetime();
    await vi.advanceTimersByTimeAsync(RUN_CONTROL_STREAM_LIFETIME_MS);
    expect(await afterLifetime()).toBeUndefined();
    expect(old.unwatch).toHaveBeenCalledOnce();
  });
});
