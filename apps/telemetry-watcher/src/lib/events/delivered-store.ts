import * as path from 'node:path';

import { openTimedJsonMap } from './timed-json-map';

export {
  DELIVERED_MAX_ENTRIES,
  DELIVERED_RETENTION_MS,
} from './timed-json-map';

/**
 * Delivery ids this host has finished with, delivered or not, so a repeat
 * of one is dropped instead of typed twice. Pub/Sub's exactly-once delivery
 * already keeps an acked message from coming back; this covers an ack that
 * did not reach Pub/Sub, a restart between typing and acking, and a router
 * that published the same delivery twice.
 *
 * Kept as a small JSON file under the user's state directory, mode 0600, and
 * pruned to the subscription's retention: an older message cannot return.
 */
export interface DeliveredStore {
  has(deliveryId: string): boolean;
  record(deliveryId: string, at: number): void;
}

export interface TimedDeliveryStore extends DeliveredStore {
  recordedAt(deliveryId: string): number | undefined;
}

export const DELIVERED_FILE = 'delivered.json';

export function fileDeliveredStore(
  directory: string,
  now: () => number = Date.now,
  fileName: string = DELIVERED_FILE,
): TimedDeliveryStore {
  const { entries, save } = openTimedJsonMap({
    filePath: path.join(directory, fileName),
    field: 'delivered',
    isValid: (value): value is number =>
      typeof value === 'number' && Number.isFinite(value),
    at: (at) => at,
    now,
  });
  return {
    recordedAt: (deliveryId) => entries.get(deliveryId),
    has: (deliveryId) => entries.has(deliveryId),
    record: (deliveryId, at) => {
      const previous = entries.get(deliveryId);
      entries.set(deliveryId, at);
      try {
        save();
      } catch (error) {
        // A redelivery must not be acked as a duplicate of a failed write.
        if (previous === undefined) entries.delete(deliveryId);
        else entries.set(deliveryId, previous);
        throw error;
      }
    },
  };
}
