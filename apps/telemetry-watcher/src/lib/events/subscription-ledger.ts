import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  DELIVERED_MAX_ENTRIES,
  DELIVERED_RETENTION_MS,
} from './delivered-store';

/**
 * Subscriptions this host knows have ended (via a terminal event or explicit
 * `lcars session unsubscribe`). Persisted beside `delivered.json` so stale
 * Pub/Sub redeliveries after a nack or restart are dropped rather than typed
 * in, and `lcars session unsubscribe <id>` can explain why an already-ended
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

export interface SubscriptionLedger {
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
  const entries = new Map<string, EndedSubscriptionRecord>();
  return {
    get: (id) => entries.get(id),
    recordEnded: (id, record) => {
      const existing = entries.get(id);
      if (existing?.reason === 'unsubscribed') return;
      entries.set(id, {
        reason: 'ended',
        ...record,
        supersededCount:
          existing?.reason === 'ended' ? existing.supersededCount : 0,
      });
    },
    recordUnsubscribed: (id, at) => {
      entries.set(id, { reason: 'unsubscribed', at });
    },
    addSuperseded: (id, count) => {
      if (count <= 0) return;
      const existing = entries.get(id);
      if (existing?.reason !== 'ended') return;
      entries.set(id, {
        ...existing,
        supersededCount: existing.supersededCount + count,
      });
    },
  };
}

export function fileSubscriptionLedger(
  directory: string,
  now: () => number = Date.now,
  fileName: string = ENDED_SUBSCRIPTIONS_FILE,
): SubscriptionLedger {
  const filePath = path.join(directory, fileName);
  const entries = new Map<string, EndedSubscriptionRecord>(read(filePath));
  prune(entries, now());
  const persist = () => {
    prune(entries, now());
    write(directory, filePath, fileName, entries);
  };
  return {
    get: (id) => entries.get(id),
    recordEnded: (id, record) => {
      const existing = entries.get(id);
      if (existing?.reason === 'unsubscribed') return;
      entries.set(id, {
        reason: 'ended',
        ...record,
        supersededCount:
          existing?.reason === 'ended' ? existing.supersededCount : 0,
      });
      persist();
    },
    recordUnsubscribed: (id, at) => {
      entries.set(id, { reason: 'unsubscribed', at });
      persist();
    },
    addSuperseded: (id, count) => {
      if (count <= 0) return;
      const existing = entries.get(id);
      if (existing?.reason !== 'ended') return;
      entries.set(id, {
        ...existing,
        supersededCount: existing.supersededCount + count,
      });
      persist();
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

function read(filePath: string): [string, EndedSubscriptionRecord][] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  const ended =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)['subscriptions']
      : undefined;
  if (typeof ended !== 'object' || ended === null) return [];
  return Object.entries(ended).filter(
    (entry): entry is [string, EndedSubscriptionRecord] =>
      isValidRecord(entry[1]),
  );
}

function prune(
  entries: Map<string, EndedSubscriptionRecord>,
  now: number,
): void {
  for (const [id, record] of entries) {
    if (now - record.at > DELIVERED_RETENTION_MS) entries.delete(id);
  }
  if (entries.size <= DELIVERED_MAX_ENTRIES) return;
  const oldest = [...entries].sort((a, b) => a[1].at - b[1].at);
  for (const [id] of oldest.slice(0, entries.size - DELIVERED_MAX_ENTRIES)) {
    entries.delete(id);
  }
}

function write(
  directory: string,
  filePath: string,
  fileName: string,
  entries: Map<string, EndedSubscriptionRecord>,
): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${fileName}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(
      temporaryPath,
      `${JSON.stringify({ version: 1, subscriptions: Object.fromEntries(entries) })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
      // Already gone or never created.
    }
    throw error;
  }
}
