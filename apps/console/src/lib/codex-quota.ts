import { z } from 'zod';

import type { CodexAuthStore } from '@/lib/codex-auth-store';

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

const authSchema = z.object({
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1).optional(),
  }),
});

const usageSchema = z.object({
  rate_limit: z.object({ allowed: z.boolean(), limit_reached: z.boolean() }),
});

/**
 * Asks Codex's usage API, with the fleet's own Codex login, whether the
 * subscription can take work now. Only that explicit answer returns true. A
 * missing login, an access token awaiting its refresh, a failed request or
 * an unrecognised body all return false, so an unknown never ends a hold.
 */
export async function codexHasQuota(
  auth: Pick<CodexAuthStore, 'read'>,
  fetchUsage: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const { authBase64 } = await auth.read();
    const { tokens } = authSchema.parse(
      JSON.parse(Buffer.from(authBase64, 'base64').toString('utf8')),
    );
    const response = await fetchUsage(CODEX_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: 'application/json',
        ...(tokens.account_id === undefined
          ? {}
          : { 'ChatGPT-Account-Id': tokens.account_id }),
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    const { rate_limit: limit } = usageSchema.parse(await response.json());
    return limit.allowed && !limit.limit_reached;
  } catch {
    return false;
  }
}
