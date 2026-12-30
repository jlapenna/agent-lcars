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
const STUCK_RENEWAL_MS = 5 * 60_000;
const CHECK_DEADLINE_MS = 10_000;
// Admission's wait for a rotated login's save ends here even if the save is
// still pending; the lease is kept until the save succeeds, so a possibly
// spent refresh token is never sent again.
const SAVE_GRACE_MS = 20_000;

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
  /** Claims renewal of the current login generation if it is unclaimed. */
  takeLease(loginGeneration: string, now: number): Promise<string | undefined>;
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

interface Deadline {
  passed: boolean;
  /** True from sending the refresh token until the rotated login is saved:
   * only that span outlasts admission's deadline. */
  rotating: boolean;
  /** Answers admission with false; called when the save lands late. */
  expire: () => void;
}

async function accessToken(
  store: ClaudeQuotaLoginStore,
  fetchImpl: typeof fetch,
  now: () => number,
  deadline: Deadline,
): Promise<string | undefined> {
  const seen = await store.read();
  const seenOauth = loginSchema.parse(seen.login).claudeAiOauth;
  if (seenOauth.expiresAt - RENEW_BEFORE_MS > now())
    return seenOauth.accessToken;
  // The lease names the login generation being renewed and is released only
  // after the rotated login is saved. Anthropic rotates refresh tokens with
  // reuse detection, so a generation whose token may have been sent is never
  // renewed again; only a newer login (renewed or re-seeded) clears it.
  const lease = await store.takeLease(seen.generation, now());
  if (lease === undefined) return undefined;
  // A renewal that finished before this lease was taken saved a newer login.
  // Nothing has been sent yet, so a failed read releases the lease.
  const current = await store.read().catch(async (error: unknown) => {
    await store.releaseLease(lease).catch(() => undefined);
    throw error;
  });
  if (current.generation !== seen.generation) {
    await store.releaseLease(lease).catch(() => undefined);
    const oauth = loginSchema.parse(current.login).claudeAiOauth;
    return oauth.expiresAt - RENEW_BEFORE_MS > now()
      ? oauth.accessToken
      : undefined;
  }
  const login = loginSchema.parse(current.login);
  const oauth = login.claudeAiOauth;
  // Past the deadline nothing awaits this renewal any more, so the refresh
  // token is not sent; the lease is released for the next admission.
  if (deadline.passed) {
    await store.releaseLease(lease).catch(() => undefined);
    return undefined;
  }
  deadline.rotating = true;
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
  // The rotated login is durable: lease cleanup and the usage read are back
  // under admission's deadline.
  deadline.rotating = false;
  if (deadline.passed) deadline.expire();
  await store.releaseLease(lease).catch(() => undefined);
  return renewed.access_token;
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
  deadlineMs: number = CHECK_DEADLINE_MS,
  saveGraceMs: number = SAVE_GRACE_MS,
): Promise<boolean> {
  const deadline: Deadline = {
    passed: false,
    rotating: false,
    expire: () => undefined,
  };
  // Admission waits at most the deadline, except while a renewal whose refresh
  // token was already sent is saving the rotated login: the request keeps the
  // instance alive until the new token is stored, for at most SAVE_GRACE_MS
  // more.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    deadline.expire = () => resolve(false);
    timer = setTimeout(() => {
      deadline.passed = true;
      if (!deadline.rotating) resolve(false);
    }, deadlineMs);
    saveTimer = setTimeout(() => {
      deadline.passed = true;
      resolve(false);
    }, deadlineMs + saveGraceMs);
  });
  const check = (async () => {
    const token = await accessToken(store, fetchImpl, now, deadline);
    if (token === undefined || deadline.passed) return false;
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
  })().catch(() => false);
  try {
    return await Promise.race([check, expired]);
  } finally {
    clearTimeout(timer);
    clearTimeout(saveTimer);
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

  async takeLease(
    loginGeneration: string,
    now: number,
  ): Promise<string | undefined> {
    const lease = this.bucket.file(CLAUDE_QUOTA_LEASE_OBJECT);
    let ifGenerationMatch = '0';
    try {
      const [metadata] = await this.bucket
        .file(CLAUDE_QUOTA_LEASE_OBJECT)
        .getMetadata();
      const [bytes] = await this.bucket
        .file(CLAUDE_QUOTA_LEASE_OBJECT, { generation: metadata.generation })
        .download();
      const held: unknown = JSON.parse(bytes.toString('utf8'));
      if (
        typeof held === 'object' &&
        held !== null &&
        'loginGeneration' in held &&
        held.loginGeneration === loginGeneration
      ) {
        const takenAt = 'takenAt' in held ? Number(held.takenAt) : now;
        if (now - takenAt > STUCK_RENEWAL_MS)
          logger.warn(
            'Claude quota login renewal was interrupted and its refresh token may be spent; re-seed it (OPERATIONS.md)',
          );
        return undefined;
      }
      ifGenerationMatch = String(metadata.generation);
    } catch (error) {
      if (storageCode(error) !== 404) throw error;
    }
    // Read the live login after observing the lease. A stale caller must
    // never replace a lease for a newer login. If the lease changes after
    // this read, the generation precondition prevents overwriting it.
    const [login] = await this.bucket
      .file(CLAUDE_QUOTA_LOGIN_OBJECT)
      .getMetadata();
    if (String(login.generation) !== loginGeneration) return undefined;
    try {
      await lease.save(JSON.stringify({ loginGeneration, takenAt: now }), {
        contentType: 'application/json',
        resumable: false,
        preconditionOpts: { ifGenerationMatch },
      });
    } catch (error) {
      if (storageCode(error) === 412) return undefined;
      throw error;
    }
    const generation = lease.metadata.generation;
    // Only the generation from our own write can be used to release a lease.
    return generation === undefined ? undefined : String(generation);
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
