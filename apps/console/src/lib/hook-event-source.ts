import 'server-only';

import { randomBytes } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type AgentEvent,
  agentEventDetailFromSummary,
  HOOK_OBJECT_ID,
  HOOK_SOURCE_NAME,
  MAX_AGENT_EVENT_CLOCK_SKEW_MS,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';

import {
  readBoundedRequestBody,
  RequestBodyTimeoutError,
} from './bounded-request-body';
import {
  parseOutlineSignature,
  verifyOutlineSignature,
} from './outline-agent-events';

/**
 * Registered webhook sources (#3849). A service posts a small signed JSON
 * event to `/api/hooks/<name>`; it becomes an agent event on `hook:<name>`
 * (and on `hook:<name>:<object>` when it names an object) and is routed like
 * any other source. The publisher contract is in OPERATIONS.md.
 */

/** A publisher sends identifiers and one short line, never content. */
export const HOOK_MAX_BODY_BYTES = 4096;
const HOOK_BODY_READ_MS = 5_000;
export const HOOK_SIGNATURE_HEADER = 'lcars-signature';
/** Accepted events per source: a burst of this many, refilled over a minute.
 * Counted per Console instance. */
export const HOOK_RATE_PER_MINUTE = 60;
/** The Secret Manager secret whose latest version is the source registry. */
export const HOOK_SOURCES_SECRET = 'AGENT_LCARS_HOOK_SOURCES';
const REGISTRY_TTL_MS = 60_000;
const MAX_SOURCES = 64;

const kindSchema = z
  .string()
  .max(64)
  .regex(/^[a-z]+(?:-[a-z]+)*$/u);

const sourceSchema = z.strictObject({
  /** The HMAC key, shared with the publishing service only. */
  secret: z.string().min(32).max(256),
  /** The kinds the source may publish; absent means any well-formed kind. */
  kinds: z.array(kindSchema).min(1).max(32).optional(),
  /** Hosts a published link may point to; a link elsewhere is dropped. */
  linkHosts: z
    .array(z.string().regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u))
    .max(8)
    .optional(),
});
export type HookSource = z.infer<typeof sourceSchema>;

export interface HookSourceRegistry {
  get(name: string): Promise<HookSource | undefined>;
}

/** Reads `{"sources": {"<name>": {...}}}`. A malformed entry is skipped and
 * reported by name, so one bad registration does not disable the others. */
export function parseHookSources(text: string): Map<string, HookSource> {
  const sources = new Map<string, HookSource>();
  const document = z
    .object({ sources: z.record(z.string(), z.unknown()) })
    .safeParse(JSON.parse(text));
  if (!document.success) throw new Error('hook source registry is malformed');
  for (const [name, value] of Object.entries(document.data.sources)) {
    const source = sourceSchema.safeParse(value);
    if (
      !HOOK_SOURCE_NAME.test(name) ||
      !source.success ||
      sources.size >= MAX_SOURCES
    ) {
      report('error', 'registration_invalid', {
        ...(HOOK_SOURCE_NAME.test(name) && { source: name }),
      });
      continue;
    }
    sources.set(name, source.data);
  }
  return sources;
}

function report(
  level: 'info' | 'warn' | 'error',
  outcome: string,
  fields: Record<string, unknown> = {},
): void {
  logger.structured(
    level,
    'Hook event received',
    { component: 'lcars-hook-events', outcome, ...fields },
    { enrich: false },
  );
}

/**
 * The registry as Secret Manager holds it. It is read at most once a minute,
 * so adding a version registers a source without a Console rollout. A secret
 * with no version, or none at all, is an empty registry; a failed read keeps
 * the last one that loaded.
 */
export class SecretManagerHookSourceRegistry implements HookSourceRegistry {
  private sources = new Map<string, HookSource>();
  private loadedAt = 0;
  private loading: Promise<void> | undefined;

  constructor(
    private readonly read: () => Promise<string | undefined>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(name: string): Promise<HookSource | undefined> {
    if (this.now() - this.loadedAt >= REGISTRY_TTL_MS) {
      this.loading ??= this.load().finally(() => {
        this.loading = undefined;
      });
      await this.loading;
    }
    return this.sources.get(name);
  }

  private async load(): Promise<void> {
    try {
      const text = await this.read();
      this.sources = text === undefined ? new Map() : parseHookSources(text);
    } catch (error) {
      // Never the error's message: a client error can carry the payload.
      report('warn', 'registry_unavailable', {
        error: error instanceof Error ? error.name : 'error',
      });
    }
    this.loadedAt = this.now();
  }
}

let auth: GoogleAuth | undefined;
async function readRegistrySecret(): Promise<string | undefined> {
  const configured = process.env[HOOK_SOURCES_SECRET];
  if (configured) return configured;
  auth ??= new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const client = await auth.getClient();
  let data: unknown;
  let failed: number | 'error' | undefined;
  try {
    ({ data } = await client.request({
      url: `https://secretmanager.googleapis.com/v1/projects/${required('PROJECT_ID')}/secrets/${HOOK_SOURCES_SECRET}/versions/latest:access`,
      timeout: 10_000,
      retry: false,
    }));
  } catch (error) {
    failed =
      (error as { response?: { status?: number } }).response?.status ??
      (error as { status?: number }).status ??
      'error';
  }
  // No container, or a container with no enabled version: nothing is
  // registered yet.
  if (failed === 404 || failed === 400) return undefined;
  // Only the status: an authenticated client error can carry headers.
  if (failed !== undefined)
    throw new Error(`hook source registry read failed (${failed})`);
  const payload = z
    .object({ payload: z.object({ data: z.string() }) })
    .parse(data).payload.data;
  return Buffer.from(payload, 'base64').toString('utf8');
}

export const hookSourceRegistry: HookSourceRegistry =
  new SecretManagerHookSourceRegistry(readRegistrySecret);

/** The publisher's event. Strict, so a service cannot post a message body or
 * any other field by accident. */
const hookEventSchema = z.strictObject({
  /** The publisher's id for this event; a repeat is acknowledged, not routed. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u),
  kind: kindSchema,
  object: z.string().regex(HOOK_OBJECT_ID).optional(),
  occurredAt: z.iso.datetime().optional(),
  summary: z.string().max(1024).optional(),
  link: z.string().max(2048).optional(),
});

/** One claim per (source, event id): the first caller routes it. */
export interface HookDeliveryStore {
  claim(source: string, id: string): Promise<boolean>;
  release(source: string, id: string): Promise<void>;
}

const DELIVERY_RETENTION_MS = 14 * 24 * 60 * 60_000;

export class FirestoreHookDeliveryStore implements HookDeliveryStore {
  constructor(private readonly firestore: () => Firestore) {}
  private doc(source: string, id: string) {
    return this.firestore()
      .collection('hookEventDeliveries')
      .doc(`${source}:${id}`);
  }
  async claim(source: string, id: string) {
    try {
      await this.doc(source, id).create({
        source,
        expiresAt: new Date(Date.now() + DELIVERY_RETENTION_MS),
      });
      return true;
    } catch (error) {
      // gRPC ALREADY_EXISTS.
      if ((error as { code?: number }).code === 6) return false;
      throw error;
    }
  }
  async release(source: string, id: string) {
    await this.doc(source, id).delete();
  }
}

let firestore: Firestore | undefined;
export const hookDeliveryStore: HookDeliveryStore =
  new FirestoreHookDeliveryStore(() => {
    firestore ??= new Firestore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    });
    return firestore;
  });

/** A token bucket per registered source. */
export class HookRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  /** Seconds to wait, or 0 when the event is admitted. */
  admit(source: string, now: number): number {
    const bucket = this.buckets.get(source) ?? {
      tokens: HOOK_RATE_PER_MINUTE,
      at: now,
    };
    const tokens = Math.min(
      HOOK_RATE_PER_MINUTE,
      bucket.tokens + ((now - bucket.at) / 60_000) * HOOK_RATE_PER_MINUTE,
    );
    if (tokens < 1) {
      this.buckets.set(source, { tokens, at: now });
      return Math.ceil(((1 - tokens) * 60) / HOOK_RATE_PER_MINUTE);
    }
    this.buckets.set(source, { tokens: tokens - 1, at: now });
    return 0;
  }
}

export interface HookReceiverDeps {
  readonly registry: HookSourceRegistry;
  readonly deliveries: HookDeliveryStore;
  readonly limiter: HookRateLimiter;
  /** Routes one event to its subscriptions; resolves to how many it reached. */
  readonly route: (event: AgentEvent) => Promise<number>;
  readonly now: () => number;
}

function json(
  status: number,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return Response.json(body, { status, ...(headers && { headers }) });
}

// The same answer for a missing or stale signature, an unknown source and a
// wrong key, so a caller cannot learn which names are registered.
const unauthorized = () => json(401, { error: 'Unauthorized' });

/** Verified against when the source is unknown, so that case costs the same
 * HMAC as a wrong key. */
const UNKNOWN_SOURCE_SECRET = randomBytes(32).toString('hex');

function hookLink(raw: string | undefined, source: HookSource) {
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return url.protocol === 'https:' &&
    source.linkHosts?.includes(url.hostname) === true &&
    /^https:\/\/[\x21-\x7e]+$/u.test(url.href)
    ? url.href
    : undefined;
}

/**
 * Receives one publisher POST. Order matters: nothing about the source is
 * revealed before its signature verifies, and the body is bounded before it
 * is read.
 */
export async function receiveHookEvent(
  request: Request,
  rawName: string,
  deps: HookReceiverDeps,
): Promise<Response> {
  const signature = parseOutlineSignature(
    request.headers.get(HOOK_SIGNATURE_HEADER),
    deps.now(),
  );
  if (!signature || !HOOK_SOURCE_NAME.test(rawName)) {
    report('info', 'unauthorized');
    return unauthorized();
  }
  let body: Buffer | undefined;
  try {
    body = await readBoundedRequestBody(
      request,
      HOOK_MAX_BODY_BYTES,
      HOOK_BODY_READ_MS,
    );
  } catch (error) {
    if (!(error instanceof RequestBodyTimeoutError)) throw error;
    report('info', 'body_timeout');
    return json(408, { error: 'Timed out reading the request body' });
  }
  if (body === undefined) {
    report('info', 'oversized');
    return json(413, {
      error: `Payload exceeds ${HOOK_MAX_BODY_BYTES} bytes`,
    });
  }
  const source = await deps.registry.get(rawName);
  if (
    !verifyOutlineSignature(
      body,
      signature,
      source?.secret ?? UNKNOWN_SOURCE_SECRET,
      deps.now(),
    ) ||
    source === undefined
  ) {
    report('info', 'unauthorized');
    return unauthorized();
  }
  // Authenticated from here on: answers may name what was wrong.
  const name = rawName;
  const retryAfter = deps.limiter.admit(name, deps.now());
  if (retryAfter > 0) {
    report('warn', 'rate_limited', { source: name });
    return json(
      429,
      { error: `More than ${HOOK_RATE_PER_MINUTE} events a minute` },
      { 'Retry-After': String(retryAfter) },
    );
  }
  let input: unknown;
  try {
    input = JSON.parse(body.toString('utf8'));
  } catch {
    report('warn', 'invalid', { source: name, reason: 'json' });
    return json(400, { error: 'Malformed JSON' });
  }
  const parsed = hookEventSchema.safeParse(input);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? 'body');
    report('warn', 'invalid', { source: name, reason: 'field' });
    return json(400, {
      error: `Invalid event field: ${/^[a-zA-Z]{1,32}$/u.test(field) ? field : 'body'}`,
    });
  }
  const hook = parsed.data;
  if (source.kinds !== undefined && !source.kinds.includes(hook.kind)) {
    report('warn', 'invalid', { source: name, reason: 'kind' });
    return json(400, {
      error: `Kind is not registered for this source; its kinds are ${source.kinds.join(', ')}`,
    });
  }
  const occurredAt = hook.occurredAt ?? new Date(deps.now()).toISOString();
  if (Date.parse(occurredAt) - deps.now() > MAX_AGENT_EVENT_CLOCK_SKEW_MS) {
    report('warn', 'invalid', { source: name, reason: 'occurred_at' });
    return json(400, { error: 'occurredAt is in the future' });
  }
  const link = hookLink(hook.link, source);
  const detail =
    hook.summary === undefined
      ? undefined
      : agentEventDetailFromSummary(hook.summary);
  const event: Omit<AgentEvent, 'key'> = {
    id: `hook.${name}.${hook.id}`,
    kind: hook.kind,
    occurredAt,
    ...(link !== undefined && { link }),
    ...(detail !== undefined && { detail }),
  };
  const fields = {
    source: name,
    kind: hook.kind,
    deliveryId: hook.id,
    ...(hook.link !== undefined && link === undefined && { linkDropped: true }),
  };
  let claimed = false;
  try {
    if (!(await deps.deliveries.claim(name, hook.id))) {
      report('info', 'duplicate', fields);
      return json(200, { ok: true, outcome: 'duplicate' });
    }
    claimed = true;
    let delivered = await deps.route({ ...event, key: `hook:${name}` });
    if (hook.object !== undefined)
      delivered += await deps.route({
        ...event,
        key: `hook:${name}:${hook.object}`,
      });
    report('info', 'routed', { ...fields, delivered });
    return json(200, {
      ok: true,
      outcome: 'routed',
      delivered,
      ...(detail !== undefined && { summary: detail }),
      ...(hook.link !== undefined && { linkKept: link !== undefined }),
    });
  } catch (error) {
    // Give the id back so the publisher's retry is routed, not called a
    // repeat. Subscriptions already reached skip the retry by event id.
    if (claimed)
      await deps.deliveries.release(name, hook.id).catch(() => undefined);
    report('error', 'failed', {
      ...fields,
      error: error instanceof Error ? error.name : 'error',
    });
    return json(
      503,
      { error: 'Hook intake is temporarily unavailable' },
      { 'Retry-After': '5' },
    );
  }
}
