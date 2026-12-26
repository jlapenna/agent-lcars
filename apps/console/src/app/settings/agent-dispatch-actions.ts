'use server';

import { auth } from '@/auth';
import {
  agentDispatchEdit,
  writeAgentDispatchSetting,
} from '@/lib/agent-dispatch';
import { createAdminAction } from '@/lib/auth-guards';

const requireAdmin = createAdminAction(auth);

export async function saveAgentDispatch(input: unknown) {
  const { user } = await requireAdmin();
  const parsed = agentDispatchEdit.safeParse(input);
  if (!user.login || !parsed.success) return { kind: 'invalid' as const };
  try {
    return await writeAgentDispatchSetting(parsed.data, user.login);
  } catch {
    return { kind: 'unavailable' as const };
  }
}
