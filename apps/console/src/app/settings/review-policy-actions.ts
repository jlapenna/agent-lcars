'use server';

import { auth } from '@/auth';
import { createAdminAction } from '@/lib/auth-guards';
import { reviewPolicyEdit, writeReviewPolicy } from '@/lib/review-policy';

const requireAdmin = createAdminAction(auth);

export async function saveReviewPolicy(input: unknown) {
  const { user } = await requireAdmin();
  const parsed = reviewPolicyEdit.safeParse(input);
  if (!user.login || !parsed.success) return { kind: 'invalid' as const };
  try {
    return await writeReviewPolicy(parsed.data, user.login);
  } catch {
    return { kind: 'unavailable' as const };
  }
}
