import { expect, it, vi } from 'vitest';

import { saveReviewPolicy } from './review-policy-actions';
const { auth, write } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn() }));
vi.mock('@/auth', () => ({ auth }));
vi.mock('@/lib/review-policy', async (original) => ({
  ...(await original<typeof import('@/lib/review-policy')>()),
  writeReviewPolicy: write,
}));
const edit = {
  revision: 0,
  automaticModelReviewsEnabled: false,
  manualReviewLabelsEnabled: true,
  automaticApprovalEnabled: false,
};
it('authenticates the operator and binds the audit actor to the session', async () => {
  auth.mockResolvedValue({ user: { isAdmin: false, login: 'viewer' } });
  await expect(saveReviewPolicy(edit)).rejects.toThrow('Unauthorized');
  auth.mockResolvedValue({ user: { isAdmin: true, login: 'operator' } });
  expect(await saveReviewPolicy({ ...edit, actor: 'other' })).toEqual({
    kind: 'invalid',
  });
  expect(
    await saveReviewPolicy({
      ...edit,
      automaticModelReviewsEnabled: true,
      automaticApprovalEnabled: true,
    }),
  ).toEqual({ kind: 'invalid' });
  expect(write).not.toHaveBeenCalled();
  await saveReviewPolicy(edit);
  expect(write).toHaveBeenCalledWith(edit, 'operator');
  const pausedWithApproval = { ...edit, automaticApprovalEnabled: true };
  await saveReviewPolicy(pausedWithApproval);
  expect(write).toHaveBeenCalledWith(pausedWithApproval, 'operator');
});
