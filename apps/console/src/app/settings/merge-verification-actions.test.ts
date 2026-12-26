import { expect, it, vi } from 'vitest';

import { saveMergeVerification } from './merge-verification-actions';
const { auth, write } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn() }));
vi.mock('@/auth', () => ({ auth }));
vi.mock('@/lib/merge-verification', async (original) => ({
  ...(await original<typeof import('@/lib/merge-verification')>()),
  writeMergeVerificationSetting: write,
}));
const edit = { revision: 0, enabled: false };

it('saves only a valid edit from an operator, under their own name', async () => {
  auth.mockResolvedValue({ user: { isAdmin: false, login: 'viewer' } });
  await expect(saveMergeVerification(edit)).rejects.toThrow('Unauthorized');
  auth.mockResolvedValue({ user: { isAdmin: true, login: 'operator' } });
  for (const invalid of [
    { ...edit, actor: 'other' },
    { ...edit, enabled: 'off' },
  ])
    expect(await saveMergeVerification(invalid)).toEqual({ kind: 'invalid' });
  expect(write).not.toHaveBeenCalled();
  await saveMergeVerification(edit);
  expect(write).toHaveBeenCalledWith(edit, 'operator');
});
