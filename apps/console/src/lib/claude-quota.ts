import 'server-only';

import { logger } from '@agent-lcars/logging';
import { type Bucket, Storage } from '@google-cloud/storage';
import { z } from 'zod';

/** The Console's own Claude login, seeded by `claude auth login` into an
 * empty config directory (OPERATIONS.md). No CLI keeps a copy: Anthropic
 * rotates refresh tokens with reuse detection, so this Console must be the
 * login's only renewer. */
export const CLAUDE_QUOTA_LOGIN_OBJECT = 'claude/quota-login.json';
export const CLAUDE_QUOTA_LEASE_OBJECT = '_leases/claude-quota-login.json';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// Claude Code's own OAuth client and token endpoint: the login was issued to it.
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_BETA = 'oauth-2025-04-20';
const REQUEST_TIMEOUT_MS = 5_000;
const RENEW_BEFORE_MS = 60_000;
const LEASE_MS = 60_000;

const oauthSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number(),
  })
  .passthrough();
const loginSchema = z.object({ claudeAiOauth: oauthSchema }).passthrough();
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
});

export interface ClaudeQuotaLoginStore {
  read(): Promise<{ login: unknown; generation: string }>;
  /** Writes the renewed login only over the generation it was read at. */
  replace(login: unknown, expectedGeneration: string): Promise<void>;
  /** The renewal lease, or undefined while another instance holds it. */
  takeLease(now: number): Promise<string | undefined>;
  releaseLease(generation: string): Promise<void>;
}

/** Every reported window, including model-scoped weekly caps, must be under
 * its limit; extra usage is billed overage, not quota. */
function usageHasRoom(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const used: number[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (key === 'extra_usage' || key === 'limits') continue;
    if (typeof value === 'object' && value !== null && 'utilization' in value)
      if (typeof value.utilization === 'number') used.push(value.utilization);
  }
  const limits = 'limits' in body ? body.limits : undefined;
  for (const limit of Array.isArray(limits) ? limits : []) {
    if (typeof limit === 'object' && limit !== null && 'percent' in limit)
      if (typeof limit.percent === 'number') used.push(limit.percent);
  }
  return used.length > 0 && used.every((percent) => percent < 100);
}

async function accessToken(
  store: ClaudeQuotaLoginStore,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<string | undefined> {
  const { claudeAiOauth: held } = loginSchema.parse((await store.read()).login);
  if (held.expiresAt - RENEW_BEFORE_MS > now()) return held.accessToken;
  const lease = await store.takeLease(now());
  if (lease === undefined) return undefined;
  try {
    // Another instance may have renewed it before this lease was taken.
    const current = await store.read();
    const login = loginSchema.parse(current.login);
    const oauth = login.claudeAiOauth;
    if (oauth.expiresAt - RENEW_BEFORE_MS > now()) return oauth.accessToken;
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-beta': OAUTH_BETA,
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: oauth.refreshToken,
        client_id: CLIENT_ID,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(
        `Claude quota login renewal failed with HTTP ${response.status}; re-seed it (OPERATIONS.md)`,
      );
      return undefined;
    }
    const renewed = tokenSchema.parse(await response.json());
    await store.replace(
      {
        ...login,
        claudeAiOauth: {
          ...oauth,
          accessToken: renewed.access_token,
          refreshToken: renewed.refresh_token ?? oauth.refreshToken,
          expiresAt: now() + renewed.expires_in * 1000,
        },
      },
      current.generation,
    );
    return renewed.access_token;
  } finally {
    await store.releaseLease(lease).catch(() => undefined);
  }
}

/**
 * Asks Claude's usage API, with the Console's own Claude login, whether the
 * subscription can take work now. Only an explicit answer that every window
 * is under its limit returns true. A missing or ended login, a renewal held
 * by another instance, a failed request or an unrecognised body all return
 * false, so an unknown never ends a hold.
 */
export async function claudeHasQuota(
  store: ClaudeQuotaLoginStore,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<boolean> {
  try {
    const token = await accessToken(store, fetchImpl, now);
    if (token === undefined) return false;
    const response = await fetchImpl(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'anthropic-beta': OAUTH_BETA,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    return usageHasRoom(await response.json());
  } catch {
    return false;
  }
}

function storageCode(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? Number((error as { code?: unknown }).code)
    : undefined;
}

class GcsClaudeQuotaLoginStore implements ClaudeQuotaLoginStore {
  constructor(private readonly bucket: Bucket) {}

  async read(): Promise<{ login: unknown; generation: string }> {
    const file = this.bucket.file(CLAUDE_QUOTA_LOGIN_OBJECT);
    const [metadata] = await file.getMetadata();
    const generation = String(metadata.generation);
    const [bytes] = await this.bucket
      .file(CLAUDE_QUOTA_LOGIN_OBJECT, { generation })
      .download();
    return { login: JSON.parse(bytes.toString('utf8')) as unknown, generation };
  }

  async replace(login: unknown, expectedGeneration: string): Promise<void> {
    await this.bucket
      .file(CLAUDE_QUOTA_LOGIN_OBJECT)
      .save(JSON.stringify(login), {
        contentType: 'application/json',
        resumable: false,
        preconditionOpts: { ifGenerationMatch: expectedGeneration },
      });
  }

  async takeLease(now: number): Promise<string | undefined> {
    const lease = this.bucket.file(CLAUDE_QUOTA_LEASE_OBJECT);
    const body = JSON.stringify({ expiresAt: now + LEASE_MS });
    let ifGenerationMatch = '0';
    try {
      const [metadata] = await lease.getMetadata();
      const [bytes] = await this.bucket
        .file(CLAUDE_QUOTA_LEASE_OBJECT, { generation: metadata.generation })
        .download();
      const held: unknown = JSON.parse(bytes.toString('utf8'));
      if (
        typeof held === 'object' &&
        held !== null &&
        'expiresAt' in held &&
        typeof held.expiresAt === 'number' &&
        held.expiresAt > now
      )
        return undefined;
      ifGenerationMatch = String(metadata.generation);
    } catch (error) {
      if (storageCode(error) !== 404) throw error;
    }
    try {
      await lease.save(body, {
        contentType: 'application/json',
        resumable: false,
        preconditionOpts: { ifGenerationMatch },
      });
    } catch (error) {
      if (storageCode(error) === 412) return undefined;
      throw error;
    }
    const generation = lease.metadata.generation;
    return generation === undefined
      ? String((await lease.getMetadata())[0].generation)
      : String(generation);
  }

  async releaseLease(generation: string): Promise<void> {
    await this.bucket
      .file(CLAUDE_QUOTA_LEASE_OBJECT)
      .delete({ ifGenerationMatch: generation });
  }
}

export function claudeQuotaLoginStore(
  bucketName: string,
): ClaudeQuotaLoginStore {
  return new GcsClaudeQuotaLoginStore(new Storage().bucket(bucketName));
}
