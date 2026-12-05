import { describe, expect, it } from 'vitest';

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
