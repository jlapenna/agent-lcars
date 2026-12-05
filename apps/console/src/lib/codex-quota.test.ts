import { describe, expect, it, vi } from 'vitest';

import type { CodexAuthSnapshot } from './codex-auth-store';
import { codexHasQuota } from './codex-quota';

const auth = {
  read: async () => ({
    authBase64: Buffer.from(
      JSON.stringify({
        tokens: { access_token: 'access', account_id: 'account' },
      }),
    ).toString('base64'),
    generation: '1',
    sha256: 'x',
  }),
};

const usage = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status });

describe('codexHasQuota', () => {
  it('is true only when the usage API says work is allowed', async () => {
    expect(
      await codexHasQuota(
        auth,
        usage(200, { rate_limit: { allowed: true, limit_reached: false } }),
      ),
    ).toBe(true);
    expect(
      await codexHasQuota(
        auth,
        usage(200, { rate_limit: { allowed: false, limit_reached: true } }),
      ),
    ).toBe(false);
  });

  it('keeps the hold when an additional quota bucket is exhausted', async () => {
    expect(
      await codexHasQuota(
        auth,
        usage(200, {
          rate_limit: { allowed: true, limit_reached: false },
          additional_rate_limits: [
            {
              limit_name: 'codex_other',
              rate_limit: { allowed: false, limit_reached: true },
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('returns within the probe budget even if the credential read stalls', async () => {
    vi.useFakeTimers();
    try {
      const fetchUsage = vi.fn(
        usage(200, {
          rate_limit: { allowed: true, limit_reached: false },
        }),
      );
      const credential = Promise.withResolvers<CodexAuthSnapshot>();
      const available = codexHasQuota(
        { read: () => credential.promise },
        fetchUsage,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await available).toBe(false);
      credential.resolve(await auth.read());
      await credential.promise;
      expect(fetchUsage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats every unknown as no quota, so a hold is kept', async () => {
    // An access token awaiting its refresh.
    expect(await codexHasQuota(auth, usage(401, {}))).toBe(false);
    // A body without the limit fields.
    expect(await codexHasQuota(auth, usage(200, { plan_type: 'pro' }))).toBe(
      false,
    );
    expect(
      await codexHasQuota(auth, async () => {
        throw new Error('network');
      }),
    ).toBe(false);
    expect(
      await codexHasQuota(
        {
          read: async () => {
            throw new Error('not seeded');
          },
        },
        usage(200, { rate_limit: { allowed: true, limit_reached: false } }),
      ),
    ).toBe(false);
  });
});
