'use server';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import {
  mergeVerificationEdit,
  writeMergeVerificationSetting,
} from '@/lib/merge-verification';

const requireAdmin = createAdminAction(auth);

export async function saveMergeVerification(input: unknown) {
  const { user } = await requireAdmin();
  const parsed = mergeVerificationEdit.safeParse(input);
  if (!user.login || !parsed.success) return { kind: 'invalid' as const };
  try {
    return await writeMergeVerificationSetting(parsed.data, user.login);
  } catch {
    return { kind: 'unavailable' as const };
  }
}
