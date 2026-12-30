import 'server-only';

import { randomBytes } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type AgentEvent,
  agentEventSchema,
  HOOK_OBJECT_ID,
  HOOK_SOURCE_NAME,
  MAX_AGENT_EVENT_CLOCK_SKEW_MS,
  RESERVED_HOOK_KINDS,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import {
  agentEventSubscriptionStore,
  type StoredAgentEventSubscription,
} from './agent-event-store';
import {
  readBoundedRequestBody,
  RequestBodyTimeoutError,
} from './bounded-request-body';
import { readConsoleSecret } from './console-runtime-secret';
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

/** A publisher sends identifiers, never content. */
export const HOOK_MAX_BODY_BYTES = 4096;
const HOOK_BODY_READ_MS = 5_000;
export const HOOK_SIGNATURE_HEADER = 'lcars-signature';
/** Accepted events per source: a burst of this many, refilled over a minute.
 * Counted per Console instance. */
export const HOOK_RATE_PER_MINUTE = 60;
/** The Secret Manager secret whose latest version is the source registry. */
export const HOOK_SOURCES_SECRET = 'AGENT_LCARS_HOOK_SOURCES';
const REGISTRY_TTL_MS = 60_000;
/** How long a registry stays in force without a successful reread. A
 * rotated key or a narrowed audience is honoured within this, even while
 * Secret Manager cannot be read. */
export const HOOK_REGISTRY_MAX_AGE_MS = 5 * 60_000;
/** How soon a failed registry read is tried again. */
const REGISTRY_RETRY_MS = 5_000;
const MAX_SOURCES = 64;

const kindSchema = z
  .string()
  .max(64)
  .regex(/^[a-z]+(?:-[a-z]+)*$/u)
  // `attention` and `all` are subscription filter words, not event names.
  .refine((kind) => !RESERVED_HOOK_KINDS.includes(kind));

const sourceSchema = z.strictObject({
  /** The HMAC key, shared with the publishing service only. */
  secret: z.string().min(32).max(256),
  /** The only kinds the source may publish, so the kind in a notice is one
   * the operator wrote, never one a publisher chose. */
  kinds: z.array(kindSchema).min(1).max(32),
  /** The notice's link, written by the operator: `{object}` is replaced by
   * the event's object token. A publisher sends no link. */
  linkTemplate: z
    .string()
    .max(512)
    .regex(
      /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/(?:[A-Za-z0-9_.~/=?&-]|\{object\})*$/u,
    )
    .optional(),
  /** Who may watch the source. Nobody else learns that it exists. */
  audience: z.strictObject({
    /** Workstation hosts whose sessions may subscribe. */
    hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u)).max(16),
    /** Whether a dispatched run may subscribe its Work. */
    work: z.boolean(),
  }),
});
export type HookSource = z.infer<typeof sourceSchema>;

export interface HookSourceRegistry {
  get(name: string): Promise<HookSource | undefined>;
}

/** A registry that cannot answer yet; neither registered nor unregistered. */
export class HookRegistryUnavailableError extends Error {}

/** Whether the registration lets this subscriber watch the source. */
export function hookAudienceAllows(
  source: HookSource,
  target: { type: 'session'; host: string } | { type: 'work' },
): boolean {
  return target.type === 'work'
    ? source.audience.work
    : source.audience.hosts.includes(target.host);
}

/** Covers clock differences between Console instances. */
export const HOOK_PURGE_MARGIN_MS = 60_000;

/** The subscription store as hook admission uses it. */
export interface HookSubscriptionStore {
  listForKey(key: string): Promise<StoredAgentEventSubscription[]>;
  listForKeyPrefix(prefix: string): Promise<StoredAgentEventSubscription[]>;
  delete(id: string, createdAt?: string): Promise<boolean>;
}

/**
 * Removes every hook subscription whose target the registry no longer
 * admits: its source is gone, or its audience was narrowed. Run after each
 * registry load, so a subscription never outlives its permission by more
 * than the registry's cache.
 */
export async function purgeHookSubscriptions(
  sources: ReadonlyMap<string, HookSource>,
  store: Pick<HookSubscriptionStore, 'listForKeyPrefix' | 'delete'>,
  /** When the registry these sources came from was read. */
  readAt: number,
): Promise<number> {
  let purged = 0;
  for (const subscription of await store.listForKeyPrefix('hook:')) {
    const name = subscription.key.split(':')[1];
    const source = sources.get(name);
    if (source && hookAudienceAllows(source, subscription.target)) continue;
    // A watch made around or after this read may have been admitted under a
    // newer registry than this one, by an instance that reread it first. It
    // is left for a sweep that read the registry after the watch was made.
    if (Date.parse(subscription.createdAt) > readAt - HOOK_PURGE_MARGIN_MS)
      continue;
    // Only the watch this sweep read: one removed and made again since has
    // the same id and may be newly permitted.
    if (!(await store.delete(subscription.id, subscription.createdAt)))
      continue;
    purged++;
    report('warn', 'subscription_purged', {
      ...(source && { source: name }),
      subscriptionId: subscription.id,
    });
  }
  return purged;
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
 * the last one that loaded, for at most {@link HOOK_REGISTRY_MAX_AGE_MS},
 * and is retried within seconds. Before a first read, and once the last one
 * is that old, the registry is unavailable, not empty: a cold instance never
 * calls a registered source unknown, and a revoked key or audience does not
 * stay authorized through an outage.
 */
export class SecretManagerHookSourceRegistry implements HookSourceRegistry {
  private sources = new Map<string, HookSource>();
  private loadedAt: number | undefined;
  private nextLoadAt = 0;
  private loading: Promise<void> | undefined;

  constructor(
    private readonly read: () => Promise<string | undefined>,
    private readonly now: () => number = Date.now,
    /** Called with each registry that loads, once it is in force. */
    private readonly onLoaded?: (
      sources: ReadonlyMap<string, HookSource>,
      readAt: number,
    ) => Promise<unknown>,
  ) {}

  async get(name: string): Promise<HookSource | undefined> {
    if (this.now() >= this.nextLoadAt) {
      this.loading ??= this.load().finally(() => {
        this.loading = undefined;
      });
      await this.loading;
    }
    // Never read, or not reread for too long: neither registered nor not.
    if (
      this.loadedAt === undefined ||
      this.now() - this.loadedAt >= HOOK_REGISTRY_MAX_AGE_MS
    )
      throw new HookRegistryUnavailableError();
    return this.sources.get(name);
  }

  private async load(): Promise<void> {
    const readAt = this.now();
    try {
      const text = await this.read();
      // The new keys and audiences take effect first. Cleaning up watches
      // is separate: it can fail without keeping an old policy in force.
      this.sources = text === undefined ? new Map() : parseHookSources(text);
      this.loadedAt = this.now();
      this.nextLoadAt = this.loadedAt + REGISTRY_TTL_MS;
    } catch (error) {
      this.nextLoadAt = this.now() + REGISTRY_RETRY_MS;
      // Never the error's message: a client error can carry the payload.
      report('warn', 'registry_unavailable', {
        error: error instanceof Error ? error.name : 'error',
      });
      return;
    }
    try {
      await this.onLoaded?.(this.sources, readAt);
    } catch (error) {
      // Delivery checks the audience itself; only the cleanup is retried.
      this.nextLoadAt = this.now() + REGISTRY_RETRY_MS;
      report('warn', 'purge_failed', {
        error: error instanceof Error ? error.name : 'error',
      });
    }
  }
}

export const hookSourceRegistry: HookSourceRegistry =
  new SecretManagerHookSourceRegistry(
    () => readConsoleSecret(HOOK_SOURCES_SECRET),
    Date.now,
    (sources, readAt) =>
      purgeHookSubscriptions(sources, agentEventSubscriptionStore, readAt),
  );

/** The publisher's event. Strict, so a service cannot post a message body or
 * any other field by accident. */
const hookEventSchema = z.strictObject({
  /** The publisher's id for this event; a repeat is acknowledged, not routed. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u),
  kind: kindSchema,
  object: z.string().regex(HOOK_OBJECT_ID).optional(),
  occurredAt: z.iso.datetime().optional(),
});

/**
 * One claim per (source, event id). `claimed`: this caller routes it, and
 * holds the token that alone may complete or release the claim. `active`:
 * another request is routing it now, so the outcome is not known yet.
 * `done`: it was routed. A claim nobody completed within
 * {@link HOOK_CLAIM_MS} is abandoned and can be claimed again, under a new
 * token, so the abandoned attempt can no longer change it.
 */
export type HookClaim =
  | {
      readonly state: 'claimed';
      readonly token: string;
      /** When the id was first claimed; kept across retries. */
      readonly receivedAt: number;
    }
  | { readonly state: 'active' | 'done' };
export interface HookDeliveryStore {
  claim(source: string, id: string, now: number): Promise<HookClaim>;
  /** Records that the event was routed, if `token` still owns the claim. */
  complete(source: string, id: string, token: string): Promise<void>;
  /** Gives the id back after a failed attempt, if `token` still owns it,
   * keeping when it was first received. */
  release(source: string, id: string, token: string): Promise<void>;
}

/** After this long an attempt that has not finished may be taken over. */
export const HOOK_CLAIM_MS = 120_000;
const DELIVERY_RETENTION_MS = 14 * 24 * 60 * 60_000;

interface HookClaimDoc {
  done?: boolean;
  claimedAt?: number;
  receivedAt?: number;
  token?: string;
}

export class FirestoreHookDeliveryStore implements HookDeliveryStore {
  constructor(private readonly firestore: () => Firestore) {}
  private doc(source: string, id: string) {
    return this.firestore()
      .collection('hookEventDeliveries')
      .doc(`${source}:${id}`);
  }
  async claim(source: string, id: string, now: number): Promise<HookClaim> {
    const ref = this.doc(source, id);
    return this.firestore().runTransaction(async (transaction) => {
      const existing = (await transaction.get(ref)).data() as
        HookClaimDoc | undefined;
      if (existing?.done === true) return { state: 'done' };
      if (existing && now - (existing.claimedAt ?? 0) < HOOK_CLAIM_MS)
        return { state: 'active' };
      const token = randomBytes(16).toString('hex');
      const receivedAt = existing?.receivedAt ?? now;
      transaction.set(ref, {
        source,
        done: false,
        claimedAt: now,
        receivedAt,
        token,
        expiresAt: new Date(now + DELIVERY_RETENTION_MS),
      });
      return { state: 'claimed', token, receivedAt };
    });
  }
  /** Applies `change` only while `token` owns an unfinished claim. */
  private async ifOwned(
    source: string,
    id: string,
    token: string,
    change: (
      transaction: FirebaseFirestore.Transaction,
      ref: FirebaseFirestore.DocumentReference,
    ) => void,
  ) {
    const ref = this.doc(source, id);
    await this.firestore().runTransaction(async (transaction) => {
      const existing = (await transaction.get(ref)).data() as
        HookClaimDoc | undefined;
      if (existing?.token === token && existing.done !== true)
        change(transaction, ref);
    });
  }
  async complete(source: string, id: string, token: string) {
    await this.ifOwned(source, id, token, (transaction, ref) =>
      transaction.update(ref, { done: true }),
    );
  }
  async release(source: string, id: string, token: string) {
    await this.ifOwned(source, id, token, (transaction, ref) =>
      // Claimable at once. The receipt time stays for the retry.
      transaction.update(ref, { claimedAt: 0, token: '' }),
    );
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
  /** Marks artifacts watched by this key (docs/artifacts.md §8.1). */
  markFeedback?: (watchKey: string, at: string) => Promise<void>;
  readonly registry: HookSourceRegistry;
  readonly deliveries: HookDeliveryStore;
  readonly limiter: HookRateLimiter;
  readonly subscriptions: Pick<HookSubscriptionStore, 'listForKey'>;
  /** Routes one event to the given subscriptions; resolves to how many it
   * reached. */
  readonly route: (
    event: AgentEvent,
    candidates: readonly StoredAgentEventSubscription[],
  ) => Promise<number>;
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

/** The registration's link for this event. A template that names the
 * object gives no link to an event without one. */
function hookLink(source: HookSource, object: string | undefined) {
  const template = source.linkTemplate;
  if (template === undefined) return undefined;
  if (!template.includes('{object}')) return template;
  return object === undefined
    ? undefined
    : template.replaceAll('{object}', object);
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
  // The auth proxy does not see this route (it would buffer the body), so
  // maintenance mode is answered here.
  if (process.env['MAINTENANCE_MODE'] === 'true')
    return new Response('System is under maintenance.', { status: 503 });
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
  let source: HookSource | undefined;
  try {
    source = await deps.registry.get(rawName);
  } catch (error) {
    if (!(error instanceof HookRegistryUnavailableError)) throw error;
    // The registry reported its own outcome; this is not an intake failure.
    return json(
      503,
      { error: 'Hook intake is temporarily unavailable' },
      { 'Retry-After': '5' },
    );
  }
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
  if (!source.kinds.includes(hook.kind)) {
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
  const link = hookLink(source, hook.object);
  // The only detail is the object token, which LCARS composes; a publisher
  // has no free text in a notice.
  const event: Omit<AgentEvent, 'key'> = {
    id: `hook.${name}.${hook.id}`,
    kind: hook.kind,
    occurredAt,
    ...(link !== undefined && { link }),
    ...(hook.object !== undefined && { detail: `object ${hook.object}` }),
  };
  const events: AgentEvent[] = [
    { ...event, key: `hook:${name}` },
    ...(hook.object === undefined
      ? []
      : [{ ...event, key: `hook:${name}:${hook.object}` }]),
  ];
  // Checked before the id is claimed, so a bad event never uses one up.
  if (
    events.some((candidate) => !agentEventSchema.safeParse(candidate).success)
  ) {
    report('warn', 'invalid', { source: name, reason: 'event' });
    return json(400, { error: 'Invalid event' });
  }
  const fields = { source: name, kind: hook.kind, deliveryId: hook.id };
  let token: string | undefined;
  try {
    const claim = await deps.deliveries.claim(name, hook.id, deps.now());
    if (claim.state === 'done') {
      report('info', 'duplicate', fields);
      return json(200, { ok: true, outcome: 'duplicate' });
    }
    if (claim.state !== 'claimed') {
      // The first attempt has not settled: its outcome is unknown, so the
      // publisher keeps retrying until it is told routed or duplicate.
      report('info', 'in_progress', fields);
      return json(
        503,
        { error: 'This event is still being routed; retry with the same id' },
        { 'Retry-After': '5' },
      );
    }
    token = claim.token;
    // Without `occurredAt`, the event is as old as its first receipt, so a
    // retry never looks newer than an agent's answer to the first attempt.
    const effectiveAt =
      hook.occurredAt ?? new Date(claim.receivedAt).toISOString();
    // Feedback on an artifact, whether or not anything is subscribed. A
    // failure is logged and never holds up delivery.
    if (hook.object !== undefined) {
      await deps
        .markFeedback?.(
          `hook:${name}:${hook.object}`,
          // Capped at the first receipt, not at this attempt's clock.
          new Date(
            Math.min(Date.parse(effectiveAt), claim.receivedAt),
          ).toISOString(),
        )
        .catch((error: unknown) => {
          logger.structured(
            'error',
            'agent-lcars: artifact feedback mark failed',
            {
              component: 'lcars-hook-events',
              source: name,
              error: String(error),
            },
            { enrich: false },
          );
        });
    }
    let delivered = 0;
    const failures: unknown[] = [];
    // Every key is attempted: a source-wide watch that cannot take the event
    // must not keep it from the watch on its object.
    for (const unstamped of events) {
      const candidate = { ...unstamped, occurredAt: effectiveAt };
      try {
        // The audience is checked again at delivery, so a watch made before
        // it was narrowed receives nothing. Removing such a watch is left to
        // the registry sweep, which knows how fresh its policy is; this
        // request's copy may be the older one.
        const permitted = (
          await deps.subscriptions.listForKey(candidate.key)
        ).filter((subscription) => {
          const allowed = hookAudienceAllows(source, subscription.target);
          if (!allowed)
            report('warn', 'subscription_skipped', {
              source: name,
              subscriptionId: subscription.id,
            });
          return allowed;
        });
        delivered += await deps.route(candidate, permitted);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
    // Routing is settled. If recording that fails, the claim expires and a
    // retry is routed again, which subscriptions skip by event id.
    const owned = claim.token;
    token = undefined;
    await deps.deliveries.complete(name, hook.id, owned).catch(() => {
      report('warn', 'complete_failed', fields);
    });
    report('info', 'routed', { ...fields, delivered });
    return json(200, {
      ok: true,
      outcome: 'routed',
      delivered,
    });
  } catch (error) {
    // Give the id back so the publisher's retry is routed at once; if that
    // fails too, the claim expires and a later retry is routed.
    // Subscriptions already reached skip the retry by event id.
    if (token !== undefined)
      await deps.deliveries
        .release(name, hook.id, token)
        .catch(() => undefined);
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
