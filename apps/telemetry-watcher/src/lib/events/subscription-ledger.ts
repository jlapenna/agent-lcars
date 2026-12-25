import * as path from 'node:path';

import { openTimedJsonMap } from './timed-json-map';

/**
 * Subscriptions this host knows have ended (via a terminal event or explicit
 * `lcars unwatch`). Persisted beside `delivered.json` so stale
 * Pub/Sub redeliveries after a nack or restart are dropped rather than typed
 * in, and `lcars unwatch <id>` can explain why an already-ended
 * subscription is gone from the console (#3745).
 */
export type EndedSubscriptionRecord =
  | {
      readonly reason: 'ended';
      readonly key: string;
      readonly kind: string;
      readonly occurredAt: string;
      readonly terminalDeliveryId: string;
      readonly supersededCount: number;
      readonly at: number;
    }
  | {
      readonly reason: 'unsubscribed';
      readonly at: number;
    };

// Public IDs are deterministic. Neither the subscription ID nor the timestamp
// can contain '@', so a new watch has a disjoint key even after a restart.
export function registrationKey(id: string, createdAt?: string): string {
  return createdAt ? id + '@' + createdAt : id;
}

export interface SubscriptionLedger {
  latest?(subscriptionId: string): EndedSubscriptionRecord | undefined;
  get(subscriptionId: string): EndedSubscriptionRecord | undefined;
  recordEnded(
    subscriptionId: string,
    record: Omit<
      Extract<EndedSubscriptionRecord, { reason: 'ended' }>,
      'reason' | 'supersededCount'
    >,
  ): void;
  recordUnsubscribed(subscriptionId: string, at: number): void;
  addSuperseded(subscriptionId: string, count: number): void;
}

export const ENDED_SUBSCRIPTIONS_FILE = 'ended-subscriptions.json';

export function memorySubscriptionLedger(): SubscriptionLedger {
  return subscriptionLedger(new Map());
}

export function fileSubscriptionLedger(
  directory: string,
  now: () => number = Date.now,
  fileName: string = ENDED_SUBSCRIPTIONS_FILE,
): SubscriptionLedger {
  const { entries, save } = openTimedJsonMap({
    filePath: path.join(directory, fileName),
    field: 'subscriptions',
    isValid: isValidRecord,
    at: (record) => record.at,
    now,
  });
  return subscriptionLedger(entries, save);
}

function subscriptionLedger(
  entries: Map<string, EndedSubscriptionRecord>,
  persist?: () => void,
): SubscriptionLedger {
  return {
    get: (id) => entries.get(id),
    latest: (id) => {
      // Only used to explain a DELETE that found no remote watch.
      // Use registration order, since Pub/Sub can deliver older events last.
      let latest = id;
      for (const key of entries.keys())
        if (key.startsWith(id + '@') && key > latest) latest = key;
      return entries.get(latest);
    },
    recordEnded: (id, record) => {
      const existing = entries.get(id);
      if (existing?.reason === 'unsubscribed') return;
      entries.set(id, {
        reason: 'ended',
        ...record,
        supersededCount:
          existing?.reason === 'ended' ? existing.supersededCount : 0,
      });
      persist?.();
    },
    recordUnsubscribed: (id, at) => {
      entries.set(id, { reason: 'unsubscribed', at });
      persist?.();
    },
    addSuperseded: (id, count) => {
      if (count <= 0) return;
      const existing = entries.get(id);
      if (existing?.reason !== 'ended') return;
      entries.set(id, {
        ...existing,
        supersededCount: existing.supersededCount + count,
      });
      persist?.();
    },
  };
}

function isValidRecord(value: unknown): value is EndedSubscriptionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  if (typeof r['at'] !== 'number' || !Number.isFinite(r['at'])) return false;
  if (r['reason'] === 'unsubscribed') return true;
  return (
    r['reason'] === 'ended' &&
    typeof r['key'] === 'string' &&
    typeof r['kind'] === 'string' &&
    typeof r['occurredAt'] === 'string' &&
    typeof r['terminalDeliveryId'] === 'string' &&
    typeof r['supersededCount'] === 'number' &&
    Number.isSafeInteger(r['supersededCount']) &&
    r['supersededCount'] >= 0
  );
}
