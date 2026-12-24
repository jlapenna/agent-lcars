import type { Session } from 'next-auth';

export function createAdminAction(
  authenticate: () => Promise<Session | null>,
): () => Promise<Session> {
  return async () => {
    const session = await authenticate();
    if (!session?.user?.isAdmin) throw new Error('Unauthorized');
    return session;
  };
}
