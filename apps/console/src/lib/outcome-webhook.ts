import 'server-only';

import { optional } from '@agent-lcars/util-server';
import { GoogleAuth } from 'google-auth-library';

/**
 * A settled native item's own outbound surface (design spec's "Slack
 * threads", decision 4). The outbox drain (`orchestrator-dispatch.ts`)
 * gains a delivery case, beside the existing GitHub outcome comment, for
 * any native item whose origin names a `thread`: its outcome is POSTed to
 * the registered webhook for that origin's `channel`, signed with this
 * console's runtime identity Google ID token for the target's audience --
 * the same mechanism `work-auth.ts` verifies on the inbound side, in the
 * other direction.
 */

export interface OutcomeWebhookTarget {
  url: string;
  audience: string;
}

/** Deliberately small, and nothing the console does not already render
 *  (spec: "no transcript content leaves the bucket"). */
export interface OutcomeWebhookPayload {
  /** Present on the distinct logical-delivery event; adapters deduplicate it
   * independently of the original execution settlement's Run identity. */
  eventId?: string;
  deliveryStage?: 'complete';
  itemId: string;
  runId: string;
  state: 'finished' | 'canceled' | 'lost';
  ok: boolean;
  parked: boolean;
  /** `Run.result.message`: the whole final message, or its first 16,384
   *  characters when it is longer (then `messageTruncated`). A webhook stays
   *  deliberately small; the whole message is at `consoleUrl` and
   *  `GET /items/{itemId}`. */
  message?: string;
  /** Present only when `message` is the inline preview of a longer message. */
  messageTruncated?: true;
  /** `Run.result.ref`, e.g. the PR URL. */
  ref?: string;
  /** `origin.thread`, echoed back for the adapter to route on. */
  thread: string;
  consoleUrl: string;
  providerFallback?: {
    originalRunId: string;
    fromRunId: string;
    reason:
      | 'provider-limit'
      | 'provider-cooldown'
      | 'agent-timeout'
      | 'agent-failed'
      | 'queue-stall';
    failureRunId: string;
    limitedPipeline: string;
  };
  reroutedTo?: { runId: string; pipeline: string };
}

function isOutcomeWebhookTarget(value: unknown): value is OutcomeWebhookTarget {
  if (typeof value !== 'object' || value === null) return false;
  const { url, audience } = value as Record<string, unknown>;
  return (
    typeof url === 'string' &&
    url.length > 0 &&
    typeof audience === 'string' &&
    audience.length > 0
  );
}

/**
 * `AGENT_LCARS_OUTCOME_WEBHOOKS` -- a JSON map from `origin.channel` to its
 * delivery target. Absent, empty, or malformed in any way (invalid JSON,
 * not an object, an entry missing `url`/`audience`) all resolve to
 * `undefined` rather than throwing: a broken config must never break the
 * outbox drain that calls this on every native item's settlement.
 */
export function outcomeWebhookFor(
  channel: string,
): OutcomeWebhookTarget | undefined {
  const raw = optional('AGENT_LCARS_OUTCOME_WEBHOOKS');
  if (raw === undefined || raw.trim() === '') return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const entry = (parsed as Record<string, unknown>)[channel];
  return isOutcomeWebhookTarget(entry) ? entry : undefined;
}

/**
 * Startup counterpart of {@link outcomeWebhookFor} (#2033). The drain stays
 * tolerant so a bad config can never break settlement, but that tolerance
 * also made a typo'd map silently disable every outcome delivery. Checking
 * the whole map once at boot turns that into a visible deploy failure; an
 * absent or empty value is still a valid "no outbound targets" deployment.
 */
export function validateOutcomeWebhooks(): void {
  const raw = optional('AGENT_LCARS_OUTCOME_WEBHOOKS');
  if (raw === undefined || raw.trim() === '') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('AGENT_LCARS_OUTCOME_WEBHOOKS is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'AGENT_LCARS_OUTCOME_WEBHOOKS must be a JSON object keyed by origin channel',
    );
  }
  for (const [channel, entry] of Object.entries(parsed)) {
    if (!isOutcomeWebhookTarget(entry)) {
      throw new Error(
        `AGENT_LCARS_OUTCOME_WEBHOOKS entry ${JSON.stringify(channel)} must have a non-empty url and audience`,
      );
    }
  }
}

let cachedAuth: GoogleAuth | undefined;
function runtimeAuth(): GoogleAuth {
  return (cachedAuth ??= new GoogleAuth());
}

/**
 * POSTs a settled run's outcome to its origin's registered webhook. Throws
 * on any non-2xx response or transport failure -- the outbox drain treats
 * that exactly like a GitHub outcome-comment delivery failure: released
 * with backoff, retired after the existing window, never a lost run.
 */
export async function deliverOutcomeWebhook(
  target: OutcomeWebhookTarget,
  payload: OutcomeWebhookPayload,
): Promise<void> {
  const client = await runtimeAuth().getIdTokenClient(target.audience);
  const headers = await client.getRequestHeaders(target.url);
  headers.set('Content-Type', 'application/json');
  if (payload.eventId !== undefined)
    headers.set('Idempotency-Key', payload.eventId);

  const response = await fetch(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(
      `outcome webhook ${target.url} returned ${response.status}`,
    );
  }
}
