import { type Bucket, Storage } from '@google-cloud/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CLAUDE_QUOTA_LEASE_OBJECT,
  claudeHasQuota,
  type ClaudeQuotaLoginStore,
  claudeQuotaLoginStore,
} from './claude-quota';

const NOW = Date.parse('2026-12-05T20:00:00Z');

function memoryStore(expiresAt: number, leaseFor?: string) {
  const state = {
    login: {
      claudeAiOauth: {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt,
        scopes: ['user:inference', 'user:profile'],
      },
    } as unknown,
    generation: 1,
    leaseFor,
  };
  const store: ClaudeQuotaLoginStore = {
    read: async () => ({
      login: structuredClone(state.login),
      generation: String(state.generation),
    }),
    replace: async (login, expected) => {
      if (expected !== String(state.generation)) throw new Error('412');
      state.login = login;
      state.generation += 1;
    },
    takeLease: async (loginGeneration) => {
      if (state.leaseFor === loginGeneration) return undefined;
      state.leaseFor = loginGeneration;
      return 'lease';
    },
    releaseLease: async () => {
      state.leaseFor = undefined;
    },
  };
  return { state, store };
}

function provider(usage: unknown, usageStatus = 200) {
  const calls: { url: string; authorization?: string; body?: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get('Authorization') ?? undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    if (url.endsWith('/v1/oauth/token'))
      return Response.json({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 28_800,
      });
    return Response.json(usage, { status: usageStatus });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const room = {
  five_hour: { utilization: 12, resets_at: '2026-12-05T23:00:00Z' },
  seven_day: { utilization: 66, resets_at: '2026-12-06T00:00:00Z' },
  seven_day_fable: { utilization: 97, resets_at: '2026-12-06T00:00:00Z' },
  extra_usage: { utilization: 100 },
};

describe('claudeHasQuota', () => {
  it('is true only while every window, including model-scoped caps, is under its limit', async () => {
    const fresh = () => memoryStore(NOW + 3_600_000).store;
    expect(
      await claudeHasQuota(fresh(), provider(room).fetchImpl, () => NOW),
    ).toBe(true);
    expect(
      await claudeHasQuota(
        fresh(),
        provider({
          ...room,
          seven_day_fable: { utilization: 100, resets_at: null },
        }).fetchImpl,
        () => NOW,
      ),
    ).toBe(false);
    expect(
      await claudeHasQuota(
        fresh(),
        provider({
          ...room,
          limits: [{ kind: 'weekly_scoped', percent: 100 }],
        }).fetchImpl,
        () => NOW,
      ),
    ).toBe(false);
  });

  it('keeps the hold for a refused request or an unrecognised body', async () => {
    const fresh = () => memoryStore(NOW + 3_600_000).store;
    for (const answer of [provider(room, 401), provider({ error: 'x' })])
      expect(await claudeHasQuota(fresh(), answer.fetchImpl, () => NOW)).toBe(
        false,
      );
  });

  it('renews an expired login once and keeps the rotated refresh token', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const { calls, fetchImpl } = provider(room);
    expect(await claudeHasQuota(store, fetchImpl, () => NOW)).toBe(true);
    expect(
      calls.filter((call) => call.url.endsWith('/oauth/token')),
    ).toHaveLength(1);
    expect(calls.at(-1)?.authorization).toBe('Bearer new-access');
    expect(state.login).toMatchObject({
      claudeAiOauth: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: NOW + 28_800_000,
        scopes: ['user:inference', 'user:profile'],
      },
    });
    expect(state.leaseFor).toBeUndefined();
  });

  it('never sends the refresh token of one login generation twice', async () => {
    // Another instance is renewing it, or a renewal stopped after sending it.
    const { store } = memoryStore(NOW - 1, '1');
    const { calls, fetchImpl } = provider(room);
    expect(await claudeHasQuota(store, fetchImpl, () => NOW)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('keeps the renewal claimed when the token endpoint refuses', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const refused = (async () =>
      new Response('{}', { status: 400 })) as unknown as typeof fetch;
    expect(await claudeHasQuota(store, refused, () => NOW)).toBe(false);
    expect(state.leaseFor).toBe('1');
  });
});

describe('Claude quota login storage', () => {
  it('preserves a newer renewal claim when a stale caller tries to take the lease', async () => {
    const save = vi.fn();
    const lease = {
      getMetadata: async () => [{ generation: '10' }],
      download: async () => [
        Buffer.from(JSON.stringify({ loginGeneration: '2', takenAt: NOW })),
      ],
      save,
      metadata: { generation: '11' },
    };
    const login = { getMetadata: async () => [{ generation: '2' }] };
    const bucket = {
      file: (name: string) =>
        name === CLAUDE_QUOTA_LEASE_OBJECT ? lease : login,
    } as unknown as Bucket;
    const mock = vi.spyOn(Storage.prototype, 'bucket').mockReturnValue(bucket);
    try {
      const store = claudeQuotaLoginStore('test-bucket');
      expect(await store.takeLease('1', NOW)).toBeUndefined();
      expect(save).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
    }
  });

  it('releases the renewal claim when the login cannot be re-read before sending', async () => {
    const { state, store } = memoryStore(NOW - 1);
    let reads = 0;
    const flakyRead = {
      ...store,
      read: async () => {
        reads += 1;
        if (reads === 2) throw new Error('503');
        return store.read();
      },
    };
    const { calls, fetchImpl } = provider(room);
    expect(await claudeHasQuota(flakyRead, fetchImpl, () => NOW, 1_000)).toBe(
      false,
    );
    expect(calls).toHaveLength(0);
    expect(state.leaseFor).toBeUndefined();
  });
});

describe('Claude quota deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers admission within its deadline while the login store stalls', async () => {
    const { store } = memoryStore(NOW + 3_600_000);
    const stalled = {
      ...store,
      read: () => new Promise<never>(() => undefined),
    };
    const checking = claudeHasQuota(
      stalled,
      provider(room).fetchImpl,
      () => NOW,
      10,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await checking).toBe(false);
  });

  it('does not send the refresh token once admission has stopped waiting', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const grant = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const slowLease = {
      ...store,
      takeLease: async (generation: string, at: number) => {
        await grant.promise;
        return store.takeLease(generation, at);
      },
      releaseLease: async (generation: string) => {
        await store.releaseLease(generation);
        released.resolve();
      },
    };
    const { calls, fetchImpl } = provider(room);
    const checking = claudeHasQuota(slowLease, fetchImpl, () => NOW, 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(await checking).toBe(false);
    grant.resolve();
    await released.promise;
    expect(calls).toHaveLength(0);
    expect(state.leaseFor).toBeUndefined();
  });

  it('waits for a renewal already sent to be saved, and no longer', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const { calls, fetchImpl } = provider(room);
    const renewal = Promise.withResolvers<void>();
    const slowRenewal: typeof fetch = async (url, init) => {
      const response = fetchImpl(url, init);
      await renewal.promise;
      return response;
    };
    const settled = vi.fn();
    const checking = claudeHasQuota(store, slowRenewal, () => NOW, 10);
    void checking.then(settled);
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).not.toHaveBeenCalled();
    renewal.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(await checking).toBe(false);
    expect(state.login).toMatchObject({
      claudeAiOauth: { refreshToken: 'new-refresh' },
    });
    expect(calls.map((call) => call.url)).not.toContain(
      'https://api.anthropic.com/api/oauth/usage',
    );
  });

  it('stops waiting for a stalled save and never resends its refresh token', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const stalledSave = {
      ...store,
      replace: () => new Promise<never>(() => undefined),
    };
    const { calls, fetchImpl } = provider(room);
    const checking = claudeHasQuota(stalledSave, fetchImpl, () => NOW, 10, 20);
    await vi.advanceTimersByTimeAsync(30);
    expect(await checking).toBe(false);
    expect(
      await claudeHasQuota(stalledSave, fetchImpl, () => NOW, 10, 20),
    ).toBe(false);
    expect(
      calls.filter((call) => call.url.endsWith('/v1/oauth/token')),
    ).toHaveLength(1);
    expect(state.leaseFor).toBe('1');
  });

  it('answers at the deadline when lease cleanup stalls after the save', async () => {
    const { state, store } = memoryStore(NOW - 1);
    const stalledRelease = {
      ...store,
      releaseLease: () => new Promise<never>(() => undefined),
    };
    const checking = claudeHasQuota(
      stalledRelease,
      provider(room).fetchImpl,
      () => NOW,
      10,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await checking).toBe(false);
    expect(state.login).toMatchObject({
      claudeAiOauth: { refreshToken: 'new-refresh' },
    });
  });
});
