import type { AgentEventSubscriptionView } from '@agent-lcars/work';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GithubSourceError,
  type GithubSourceFailure,
} from './github-stream-failure';
import type { OpenPreviewListener } from './github-stream-process';
import type { GithubPreviewRead } from './github-stream-source';
import { GithubStreams } from './github-streams';
import { DeliveryMetrics } from './metrics';
import type { SubscriptionForwarder } from './subscribe-forwarder';
import { sourceForwarderStubs } from './test-fixtures';

const now = Date.parse('2026-11-26T00:00:00.000Z');
const refused = {
  ok: false,
  error: 'invalid-request',
  message: 'Unrecognized field',
  retryable: false,
} as const;
const subscriptions = new Set<GithubStreams>();
afterEach(async () => {
  await Promise.all([...subscriptions].map((s) => s.stop()));
  subscriptions.clear();
  vi.useRealTimers();
});
function setup({
  attachFailure = false,
  readFailure = false,
  existing = false,
} = {}) {
  const rows = new Map<string, AgentEventSubscriptionView>();
  const row = (sessionId: string): AgentEventSubscriptionView => ({
    id: sessionId,
    key: 'github:pr:acme/widgets#8',
    source: 'github:pr',
    githubStream: true,
    kinds: ['merged'],
    until: 'merged',
    target: { type: 'session', sessionId, host: 'pike' },
    createdAt: new Date(now).toISOString(),
  });
  if (existing) rows.set('s1', row('s1'));
  const base: SubscriptionForwarder = {
    subscribe: vi.fn<SubscriptionForwarder['subscribe']>(
      async (sessionId, _request, native) => {
        if (!native)
          return {
            ok: false,
            error: 'forbidden',
            message:
              'GitHub event delivery is not available: the App source does not watch this repository',
            retryable: false,
          };
        rows.set(sessionId, rows.get(sessionId) ?? row(sessionId));
        return { ok: true, value: rows.get(sessionId)! };
      },
    ),
    list: vi.fn<SubscriptionForwarder['list']>(async () => ({
      ok: true,
      value: [...rows.values()],
    })),
    unsubscribe: vi.fn<SubscriptionForwarder['unsubscribe']>(async (id) => {
      rows.delete(id);
      return { ok: true, value: { id } };
    }),
    reportSession: vi.fn<SubscriptionForwarder['reportSession']>(async () => ({
      ok: true,
      value: { eventId: 'ended', delivered: 0 },
    })),
    ...sourceForwarderStubs(),
    reportGithub: vi.fn<SubscriptionForwarder['reportGithub']>(async () => ({
      ok: true,
      value: { eventId: 'event', delivered: 1 },
    })),
  };
  const handles: {
    attach: () => void;
    event: (e: unknown) => void;
    detach: (reason?: 'reconnect' | 'error') => void;
    close: (reason?: GithubSourceFailure) => void;
    stop: ReturnType<typeof vi.fn>;
  }[] = [];
  const open: OpenPreviewListener = vi.fn((_url, attach, event, detach) => {
    let close: (reason?: GithubSourceFailure) => void;
    const closed = new Promise<GithubSourceFailure | undefined>((resolve) => {
      close = resolve;
    });
    const stop = vi.fn(async () => {
      close();
    });
    handles.push({
      attach,
      event,
      detach: (reason = 'reconnect') => detach?.(reason),
      close: (reason) => close(reason),
      stop,
    });
    return {
      ready: attachFailure
        ? Promise.reject(new GithubSourceError('host-limit'))
        : Promise.resolve().then(attach),
      closed,
      stop,
    };
  });
  const pr = { merged: false };
  const api = {
    get: vi.fn(async () => {
      if (readFailure) throw new Error('offline');
      const { merged } = pr;
      return {
        number: 8,
        state: merged ? 'closed' : 'open',
        merged,
        merged_at: merged ? new Date(now).toISOString() : null,
        closed_at: null,
        updated_at: new Date(now).toISOString(),
        merged_by: merged ? { login: 'maintainer' } : null,
        user: { login: 'author' },
        author_association: 'NONE',
        mergeable: true,
        head: { sha: 'a'.repeat(40), repo: { full_name: 'fork/widgets' } },
        base: { repo: { full_name: 'acme/widgets' } },
      };
    }),
    pages: vi.fn<GithubPreviewRead['pages']>(async () => [[]]),
    stop: vi.fn(),
  };
  const metrics = new DeliveryMetrics();
  const log = vi.fn();
  const cursors = new Map<string, string>();
  const checkpoints = {
    get: (key: string) => cursors.get(key),
    set: vi.fn((key: string, at: string) => {
      cursors.set(key, at);
    }),
  };
  const streams = new GithubStreams({
    forwarder: base,
    api,
    checkpoints,
    open,
    metrics,
    log,
    now: () => now,
  });
  subscriptions.add(streams);
  const subscribe = (sessionId = 's1') =>
    streams.forwarder.subscribe(sessionId, {
      key: 'github:pr:acme/widgets#8',
      kinds: ['merged'],
      until: 'merged',
    });
  return {
    streams,
    pr,
    base,
    open,
    handles,
    api,
    metrics,
    log,
    subscribe,
    rows,
    checkpoints,
  };
}

describe('host GitHub stream lifecycle', () => {
  it('confirms subscribe only after attach and authoritative state read', async () => {
    const t = setup();
    expect(await t.subscribe()).toMatchObject({
      ok: true,
      value: { githubStream: true },
    });
    expect(t.api.get).toHaveBeenCalled();
    expect(t.metrics.githubStreamsWanted).toBe(1);
    expect(t.metrics.githubStreamsOpen).toBe(1);
    expect(t.metrics.githubSnapshots).toBe(1);
  });
  it.each([{ attachFailure: true }, { readFailure: true }])(
    'removes newly registered waits on initial failure %j',
    async (options) => {
      const t = setup(options);
      expect(await t.subscribe()).toMatchObject({
        ok: false,
        error: 'unavailable',
      });
      expect(t.base.unsubscribe).toHaveBeenCalledWith(
        's1',
        new Date(now).toISOString(),
      );
      expect(t.rows.size).toBe(0);
      expect(t.metrics.githubStreamsWanted).toBe(0);
      expect(t.handles[0].stop).toHaveBeenCalled();
    },
  );
  it.each([
    [{ attachFailure: true }, 'host-limit', 'no process or memory room'],
    [{ readFailure: true }, 'read-failed', 'could not be read'],
  ] as const)(
    'refuses with the real cause %j',
    async (options, reason, says) => {
      const t = setup(options);
      const refusal = await t.subscribe();
      expect(refusal).toMatchObject({
        ok: false,
        message: expect.stringContaining(`(${reason})`),
      });
      expect(refusal).toMatchObject({ message: expect.stringContaining(says) });
      expect(t.log).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    },
  );
  it.each([false, true])(
    'refuses a watch before the CLI gives up, and a late success revives nothing (already watched: %s)',
    async (existing) => {
      vi.useFakeTimers();
      const t = setup({ existing });
      // A read held up behind a restart's other reads.
      const answer = await t.api.get();
      let finish!: () => void;
      t.api.get.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(answer);
          }),
      );
      const pending = t.subscribe();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await pending).toMatchObject({
        ok: false,
        message: expect.stringContaining('(timed-out)'),
      });
      expect(t.log).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'timed-out' }),
      );
      finish();
      await vi.advanceTimersByTimeAsync(5_000);
      // Only a registration this request made is removed.
      expect(t.rows.size).toBe(existing ? 1 : 0);
      expect(t.metrics.githubStreamsWanted).toBe(existing ? 1 : 0);
      expect(t.metrics.githubStreamsOpen).toBe(existing ? 1 : 0);
    },
  );
  it('registers nothing for a request that waited too long to begin', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.api.get.mockImplementationOnce(() => new Promise(() => undefined));
    const first = t.subscribe();
    const second = t.subscribe();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await first).toMatchObject({ ok: false });
    expect(await second).toMatchObject({
      ok: false,
      message: expect.stringContaining('(timed-out)'),
    });
    expect(t.rows.size).toBe(0);
  });
  it('logs why it refused to join a listener that is reconnecting', async () => {
    const t = setup();
    await t.subscribe();
    t.handles[0].detach();
    expect(await t.subscribe('s2')).toMatchObject({ ok: false });
    expect(t.log).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'reconnecting' }),
    );
  });
  it('counts a short session queue wait against the confirmation deadline', async () => {
    vi.useFakeTimers();
    const t = setup();
    vi.mocked(t.base.subscribe).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      return refused;
    });
    const answer = await t.api.get();
    t.api.get.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 65_000));
      return answer;
    });

    const first = t.subscribe();
    const queued = t.subscribe();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toEqual(refused);
    expect(t.rows.size).toBe(1);

    // The read fits a fresh 90 seconds, but only 60 remain after queueing.
    await vi.advanceTimersByTimeAsync(60_000);
    const registrationsAtDeadline = t.rows.size;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(registrationsAtDeadline).toBe(0);
    expect(await queued).toMatchObject({
      ok: false,
      message: expect.stringContaining('(timed-out)'),
    });
    expect(t.metrics.githubStreamsOpen).toBe(0);
  });
  it('retries a restored watch whose listener could not be started', async () => {
    vi.useFakeTimers();
    const t = setup({ existing: true });
    vi.mocked(t.open).mockImplementationOnce(() => {
      throw new GithubSourceError('host-limit');
    });
    await t.streams.restore();
    expect(t.metrics.githubSourcesFailed).toBe(1);
    expect(t.log).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'host-limit' }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.metrics.githubStreamsOpen).toBe(1);
    expect(t.metrics.githubSourcesFailed).toBe(0);
  });
  it('renews a listener without calling it a failure, and names a real one', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    t.handles[0].close();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.open).toHaveBeenCalledTimes(2);
    expect(t.metrics.githubStreamsOpen).toBe(1);
    expect(t.metrics.githubErrors).toBe(0);
    expect(t.metrics.githubReconnects).toBe(1);
    expect(t.log).not.toHaveBeenCalled();
    t.handles[1].close('host-limit');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'host-limit' }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.metrics.githubStreamsOpen).toBe(1);
  });
  it('catches up a merge after a stuck reconnect and retires the last watch', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    const key = 'github:pr:acme/widgets#8';
    t.handles[0].detach('error');
    expect(t.metrics.githubStreamsOpen).toBe(0);
    expect(t.metrics.githubStreamsWanted).toBe(1);
    expect(t.log).toHaveBeenCalledWith(
      expect.objectContaining({ key, reason: 'error' }),
    );
    t.handles[0].close('timed-out');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.metrics.githubSourcesFailed).toBe(1);
    t.pr.merged = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.log).toHaveBeenCalledWith(
      expect.objectContaining({ key, msg: 'GitHub preview stream reattached' }),
    );
    expect(t.base.reportGithub).toHaveBeenCalledWith(
      expect.objectContaining({ key, kind: 'merged' }),
    );
    expect(t.handles[1].stop).toHaveBeenCalledOnce();
    expect(t.metrics.githubStreamsWanted).toBe(0);
    expect(t.metrics.githubStreamsOpen).toBe(0);
    expect(t.metrics.githubSourcesFailed).toBe(0);
  });
  it('starts no further read once it stops', async () => {
    const t = setup();
    await t.streams.stop();
    expect(t.api.stop).toHaveBeenCalled();
  });
  it('stops retrying an obsolete attachment after a guarded rollback conflicts', async () => {
    const t = setup({ attachFailure: true });
    vi.mocked(t.base.unsubscribe).mockResolvedValueOnce({
      ok: false,
      error: 'conflict',
      message: 'Watch changed',
      retryable: false,
    });
    expect((await t.subscribe()).ok).toBe(false);
    expect(t.metrics.githubStreamsWanted).toBe(0);
    expect(t.handles[0].stop).toHaveBeenCalled();
  });

  it('retries only guarded cleanup across an upgrade and a transient failure', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    const { createdAt } = t.rows.get('s1')!;
    vi.mocked(t.base.unsubscribe)
      .mockResolvedValueOnce(refused)
      .mockResolvedValueOnce({
        ok: false,
        error: 'unavailable',
        message: 'Offline',
        retryable: true,
      });
    expect(
      await t.streams.forwarder.reportSession('s1', 'ended', createdAt),
    ).toMatchObject({ ok: true });
    expect(t.metrics.githubStreamsOpen).toBe(1);
    expect(t.metrics.githubErrors).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.metrics.githubStreamsOpen).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.base.unsubscribe).toHaveBeenCalledTimes(3);
    expect(vi.mocked(t.base.unsubscribe).mock.calls).toEqual([
      ['s1', createdAt],
      ['s1', createdAt],
      ['s1', createdAt],
    ]);
    expect(t.base.reportSession).toHaveBeenCalledTimes(1);
    expect(t.metrics.githubStreamsWanted).toBe(0);
    expect(t.handles[0].stop).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'replace', 'reattach'] as const)(
    'cancels pending cleanup on %s',
    async (action) => {
      vi.useFakeTimers();
      const t = setup();
      await t.subscribe();
      const prior = t.rows.get('s1')!;
      vi.mocked(t.base.unsubscribe).mockResolvedValueOnce(refused);
      await t.streams.forwarder.reportSession('s1', 'ended', prior.createdAt);
      let success = true;
      if (action === 'stop') await t.streams.stop();
      else {
        if (action === 'replace')
          t.rows.set('s1', {
            ...prior,
            createdAt: new Date(now + 1000).toISOString(),
          });
        success = (await t.subscribe()).ok;
      }
      expect(success).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.base.unsubscribe).toHaveBeenCalledExactlyOnceWith(
        's1',
        prior.createdAt,
      );
      expect(t.rows.has('s1')).toBe(true);
    },
  );

  it('preserves pending cleanup after a failed reattachment', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    const { createdAt } = t.rows.get('s1')!;
    vi.mocked(t.base.unsubscribe).mockResolvedValueOnce(refused);
    await t.streams.forwarder.reportSession('s1', 'ended', createdAt);
    t.api.get.mockRejectedValueOnce(new Error('offline'));
    expect((await t.subscribe()).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.base.unsubscribe).toHaveBeenCalledTimes(2);
    expect(t.base.unsubscribe).toHaveBeenLastCalledWith('s1', createdAt);
    expect(t.metrics.githubStreamsWanted).toBe(0);
  });

  it('keeps ordinary unwatch failures visible without retry or detachment', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    vi.mocked(t.base.unsubscribe).mockResolvedValueOnce(refused);
    expect(await t.streams.forwarder.unsubscribe('s1')).toEqual(refused);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.base.unsubscribe).toHaveBeenCalledTimes(1);
    expect(t.metrics.githubStreamsOpen).toBe(1);
  });

  it('cancels a pending rollback when a deliberate retry reuses the same registration', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.api.get.mockRejectedValueOnce(new Error('offline'));
    vi.mocked(t.base.unsubscribe).mockResolvedValueOnce(refused);
    expect((await t.subscribe()).ok).toBe(false);
    const prior = t.rows.get('s1')!;
    expect(await t.subscribe()).toEqual({ ok: true, value: prior });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.base.unsubscribe).toHaveBeenCalledExactlyOnceWith(
      's1',
      prior.createdAt,
    );
    expect(t.metrics.githubStreamsOpen).toBe(1);
  });

  it('waits for an in-flight cleanup before reusing a registration', async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.subscribe();
    const prior = t.rows.get('s1')!;
    let finish!: () => void;
    vi.mocked(t.base.unsubscribe)
      .mockResolvedValueOnce(refused)
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return refused;
      });
    await t.streams.forwarder.reportSession('s1', 'ended', prior.createdAt);
    await vi.advanceTimersByTimeAsync(1000);
    const reattach = t.subscribe();
    expect(t.base.subscribe).toHaveBeenCalledTimes(2);
    finish();
    expect((await reattach).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.base.unsubscribe).toHaveBeenCalledTimes(2);
    expect(t.metrics.githubStreamsOpen).toBe(1);
  });

  it.each(['replace', 'reattach'] as const)(
    'preserves a %s during the session end report',
    async (action) => {
      const t = setup();
      await t.subscribe();
      const prior = t.rows.get('s1')!;
      vi.mocked(t.base.reportSession).mockImplementationOnce(async () => {
        if (action === 'replace')
          t.rows.set('s1', {
            ...prior,
            createdAt: new Date(now + 1000).toISOString(),
          });
        expect((await t.subscribe()).ok).toBe(true);
        return { ok: true, value: { eventId: 'ended', delivered: 0 } };
      });
      expect(
        (
          await t.streams.forwarder.reportSession(
            's1',
            'ended',
            prior.createdAt,
          )
        ).ok,
      ).toBe(true);
      expect(t.base.unsubscribe).not.toHaveBeenCalled();
      expect(t.metrics.githubStreamsOpen).toBe(1);
      expect(t.handles[0].stop).not.toHaveBeenCalled();
    },
  );

  it('preserves pre-existing registrations on a failed reattach', async () => {
    const t = setup({ attachFailure: true, existing: true });
    expect(await t.subscribe()).toMatchObject({ ok: false });
    expect(t.base.unsubscribe).not.toHaveBeenCalled();
    expect(t.rows.size).toBe(1);
    expect(t.metrics.githubStreamsWanted).toBe(1);
  });
  it('does not detach a replacement while an earlier DELETE is returning', async () => {
    const t = setup();
    await t.subscribe();
    const prior = t.rows.get('s1')!;
    vi.mocked(t.base.unsubscribe).mockImplementationOnce(async (id) => {
      t.rows.set(id, {
        ...prior,
        createdAt: new Date(now + 1000).toISOString(),
      });
      expect((await t.subscribe()).ok).toBe(true);
      return { ok: true, value: { id, createdAt: prior.createdAt } };
    });
    await t.streams.forwarder.unsubscribe('s1');
    expect(t.metrics.githubStreamsWanted).toBe(1);
    expect(t.handles[0].stop).not.toHaveBeenCalled();
  });

  it('shares one stream and closes it only after the final session unsubscribes', async () => {
    const t = setup();
    await t.subscribe();
    await t.subscribe('s2');
    expect(t.open).toHaveBeenCalledTimes(1);
    await t.streams.forwarder.unsubscribe('s1');
    expect(t.handles[0].stop).not.toHaveBeenCalled();
    await t.streams.forwarder.unsubscribe('s2');
    expect(t.handles[0].stop).toHaveBeenCalledTimes(1);
    expect(t.metrics.githubStreamsWanted).toBe(0);
  });
  it('keeps one listener when a new subscriber attaches during retry backoff', async () => {
    vi.useFakeTimers();
    const t = setup({ attachFailure: true, existing: true });
    expect(await t.subscribe()).toMatchObject({ ok: false });
    let finishAttach!: () => void;
    let close!: () => void;
    const closed = new Promise<undefined>((resolve) => {
      close = () => resolve(undefined);
    });
    const stop = vi.fn(async () => close());
    vi.mocked(t.open).mockImplementationOnce((_url, attach) => ({
      ready: new Promise<void>((resolve) => {
        finishAttach = () => {
          attach();
          resolve();
        };
      }),
      closed,
      stop,
    }));
    const pending = t.subscribe('s2');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.open).toHaveBeenCalledTimes(2);
    finishAttach();
    expect(await pending).toMatchObject({ ok: true });
    await t.streams.forwarder.unsubscribe('s2');
    expect(stop).not.toHaveBeenCalled();
    await t.streams.forwarder.unsubscribe('s1');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(t.metrics.githubStreamsWanted).toBe(0);
  });
  it('rereads on every reconnect and ignores malformed notices', async () => {
    const t = setup();
    await t.subscribe();
    t.handles[0].detach();
    expect(t.metrics.githubStreamsOpen).toBe(0);
    // A routine close is a reconnect, not a source failure.
    expect(t.metrics.githubReconnects).toBe(1);
    expect(t.metrics.githubErrors).toBe(0);
    t.handles[0].attach();
    await vi.waitFor(() => expect(t.api.get).toHaveBeenCalledTimes(2));
    expect(t.metrics.githubStreamsOpen).toBe(1);
    t.handles[0].detach('error');
    expect(t.metrics.githubErrors).toBe(1);
    t.handles[0].event({
      type: 'com.github.pull_request.state.changed.v1',
      data: { api_url: 'https://evil.example/read' },
    });
    await Promise.resolve();
    expect(t.api.get).toHaveBeenCalledTimes(2);
  });
  it('does not confirm a new registration while its shared stream is detached', async () => {
    const t = setup();
    await t.subscribe();
    t.handles[0].detach();
    expect(await t.subscribe('s2')).toMatchObject({
      ok: false,
      error: 'unavailable',
    });
    expect(t.rows.has('s2')).toBe(false);
    expect(t.rows.has('s1')).toBe(true);
    expect(t.metrics.githubStreamsWanted).toBe(1);
  });
  it('refuses success if an attached shared stream detaches during the registration read', async () => {
    const t = setup();
    await t.subscribe();
    const original = await t.api.get.mock.results[0].value;
    let finish: (value: typeof original) => void;
    t.api.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = t.subscribe('s2');
    await vi.waitFor(() => expect(t.api.get).toHaveBeenCalledTimes(2));
    t.handles[0].detach();
    finish!(original);
    expect(await pending).toMatchObject({ ok: false, error: 'unavailable' });
    expect(t.rows.has('s1')).toBe(true);
    expect(t.rows.has('s2')).toBe(false);
  });
  it('covers the full allowed clock skew when checkpointing review catch-up', async () => {
    const t = setup({ existing: true });
    const prior = t.rows.get('s1')!;
    t.rows.set('s1', {
      ...prior,
      createdAt: new Date(now - 10 * 60_000).toISOString(),
      kinds: ['review', 'merged'],
    });
    await t.streams.restore();
    const since = t.checkpoints.get(prior.key)!;
    // Host clock is four minutes ahead of the review's GitHub timestamp.
    expect(Date.parse(since)).toBeLessThan(now - 4 * 60_000);
    t.api.pages.mockImplementation(async (path) =>
      path.includes('/reviews')
        ? [
            [
              {
                id: 42,
                user: { login: 'maintainer' },
                author_association: 'MEMBER',
                submitted_at: new Date(now - 4 * 60_000).toISOString(),
                state: 'APPROVED',
              },
            ],
          ]
        : [[]],
    );
    t.handles[0].attach();
    await vi.waitFor(() =>
      expect(t.base.reportGithub).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'review', actor: 'maintainer' }),
      ),
    );
  });
  it('never moves a catch-up cursor before registration while covering skew', async () => {
    const t = setup();
    await t.subscribe();
    expect(Date.parse(t.checkpoints.get('github:pr:acme/widgets#8')!)).toBe(
      now,
    );
    t.api.pages.mockImplementation(async (path) =>
      path.includes('/reviews')
        ? [
            [
              {
                id: 13,
                user: { login: 'maintainer' },
                author_association: 'MEMBER',
                submitted_at: new Date(now - 2 * 60_000).toISOString(),
                state: 'APPROVED',
              },
            ],
          ]
        : [[]],
    );
    t.handles[0].attach();
    await vi.waitFor(() => expect(t.api.get).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(t.metrics.githubSnapshots).toBe(2));
    expect(t.base.reportGithub).not.toHaveBeenCalled();
  });
  it('keeps a comment wait registered after the comment, and reports again while a receipt is pending', async () => {
    const t = setup({ existing: true });
    const wait = { kinds: ['comment'], until: 'comment' };
    const older = new Date(now - 10 * 60_000).toISOString();
    t.rows.set('s1', { ...t.rows.get('s1')!, ...wait, createdAt: older });
    t.rows.set('s2', { ...t.rows.get('s1')!, id: 's2' });
    t.rows.set('s2', {
      ...t.rows.get('s2')!,
      createdAt: new Date(now).toISOString(),
    });
    t.api.pages.mockImplementation(async (path) =>
      path.includes('/comments?')
        ? [
            [
              {
                id: 7,
                user: { login: 'maintainer' },
                author_association: 'MEMBER',
                // Older than the overlap a finished read keeps.
                created_at: new Date(now - 6 * 60_000).toISOString(),
              },
            ],
          ]
        : [[]],
    );
    vi.mocked(t.base.reportGithub).mockResolvedValueOnce({
      ok: true,
      value: { eventId: 'event', delivered: 0, receiptPending: true },
    });
    vi.useFakeTimers();
    await t.streams.restore();
    await vi.waitFor(() => expect(t.base.reportGithub).toHaveBeenCalled());
    expect(t.metrics.githubStreamsWanted).toBe(1);
    const reports = vi.mocked(t.base.reportGithub).mock.calls.length;
    expect(t.checkpoints.set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(vi.mocked(t.base.reportGithub).mock.calls.length).toBeGreaterThan(
      reports,
    );
    expect(t.base.reportGithub).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'comment', createdCommentId: '7' }),
    );
    expect(t.checkpoints.set).toHaveBeenCalled();
    expect(t.metrics.githubErrors).toBe(0);
  });
  it('restores only marked native sources after agent restart', async () => {
    const t = setup({ existing: true });
    await t.streams.restore();
    expect(t.open).toHaveBeenCalledTimes(1);
    expect(t.metrics.githubRestoreReady).toBe(1);
    await t.streams.forwarder.reportSession(
      's1',
      'ended',
      new Date(now).toISOString(),
    );
    expect(t.base.unsubscribe).toHaveBeenCalledWith(
      's1',
      new Date(now).toISOString(),
    );
    expect(t.handles[0].stop).toHaveBeenCalled();
  });
});
