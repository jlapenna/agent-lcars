import { expect, it, vi } from 'vitest';

import { saveRunnerDrive } from './runner-drive-actions';
const { auth, write } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn() }));
vi.mock('@/auth', () => ({ auth }));
vi.mock('@/lib/runner-drive', async (original) => ({
  ...(await original<typeof import('@/lib/runner-drive')>()),
  writeRunnerDriveSetting: write,
}));
const edit = { revision: 0, scopes: { codex: 'except-reviews' } };

it('saves only a valid edit from an operator, under their own name', async () => {
  auth.mockResolvedValue({ user: { isAdmin: false, login: 'viewer' } });
  await expect(saveRunnerDrive(edit)).rejects.toThrow('Unauthorized');
  auth.mockResolvedValue({ user: { isAdmin: true, login: 'operator' } });
  for (const invalid of [
    { ...edit, actor: 'other' },
    { ...edit, scopes: { codex: 'on' } },
    { ...edit, scopes: { goose: 'all' } },
  ])
    expect(await saveRunnerDrive(invalid)).toEqual({ kind: 'invalid' });
  expect(write).not.toHaveBeenCalled();
  await saveRunnerDrive(edit);
  expect(write).toHaveBeenCalledWith(edit, 'operator');
});
