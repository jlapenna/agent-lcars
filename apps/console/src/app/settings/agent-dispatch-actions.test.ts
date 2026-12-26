import { expect, it, vi } from 'vitest';

import { saveAgentDispatch } from './agent-dispatch-actions';
const { auth, write } = vi.hoisted(() => ({ auth: vi.fn(), write: vi.fn() }));
vi.mock('@/auth', () => ({ auth }));
vi.mock('@/lib/agent-dispatch', async (original) => ({
  ...(await original<typeof import('@/lib/agent-dispatch')>()),
  writeAgentDispatchSetting: write,
}));
const edit = { revision: 0, off: ['codex'] };

it('saves only a valid edit from an operator, under their own name', async () => {
  auth.mockResolvedValue({ user: { isAdmin: false, login: 'viewer' } });
  await expect(saveAgentDispatch(edit)).rejects.toThrow('Unauthorized');
  auth.mockResolvedValue({ user: { isAdmin: true, login: 'operator' } });
  for (const invalid of [
    { ...edit, actor: 'other' },
    { ...edit, off: 'codex' },
    { ...edit, off: ['goose'] },
  ])
    expect(await saveAgentDispatch(invalid)).toEqual({ kind: 'invalid' });
  expect(write).not.toHaveBeenCalled();
  await saveAgentDispatch(edit);
  expect(write).toHaveBeenCalledWith(edit, 'operator');
});
