'use server';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { runnerDriveEdit, writeRunnerDriveSetting } from '@/lib/runner-drive';

const requireAdmin = createAdminAction(auth);

export async function saveRunnerDrive(input: unknown) {
  const { user } = await requireAdmin();
  const parsed = runnerDriveEdit.safeParse(input);
  if (!user.login || !parsed.success) return { kind: 'invalid' as const };
  try {
    return await writeRunnerDriveSetting(parsed.data, user.login);
  } catch {
    return { kind: 'unavailable' as const };
  }
}
