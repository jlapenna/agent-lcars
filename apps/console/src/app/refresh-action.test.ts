import { beforeEach, describe, expect, it, vi } from 'vitest';

const { auth, revalidatePath } = vi.hoisted(() => ({
  auth: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('../auth', () => ({ auth }));
vi.mock('next/cache', () => ({ revalidatePath }));

import { refreshDashboard } from './refresh-action';

describe('refreshDashboard', () => {
  beforeEach(() => {
    auth.mockResolvedValue({ user: { id: 'u', isAdmin: true } });
    revalidatePath.mockReset();
  });

  it.each(['/', '/inbox', '/agents', '/sessions', '/work', '/work/workflows'])(
    'refreshes the live route %s',
    async (path) => {
      await refreshDashboard(path);
      expect(revalidatePath).toHaveBeenCalledWith(path);
    },
  );

  it('refuses any other route and any non-admin', async () => {
    await expect(refreshDashboard('/shuttlebay')).rejects.toThrow(
      'Invalid dashboard path',
    );
    auth.mockResolvedValue({ user: { id: 'u', isAdmin: false } });
    await expect(refreshDashboard('/work')).rejects.toThrow('Unauthorized');
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
