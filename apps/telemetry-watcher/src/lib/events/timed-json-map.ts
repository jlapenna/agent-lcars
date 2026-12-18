import * as fs from 'node:fs';

import { writeJsonAtomic } from '../atomic-file';

/** The subscription's message retention (infra/terraform/agent_events.tf),
 * plus a day of slack: an older message cannot return. */
export const DELIVERED_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
/** Bounds each file whatever the rate; the oldest entries go first. */
export const DELIVERED_MAX_ENTRIES = 20_000;

export interface TimedJsonMapOptions<V> {
  readonly filePath: string;
  /** The top-level field holding the entries: `{version: 1, [field]: {...}}`. */
  readonly field: string;
  readonly isValid: (value: unknown) => value is V;
  /** When the entry was recorded, in epoch milliseconds. */
  readonly at: (value: V) => number;
  readonly now?: () => number;
}

/**
 * A string-keyed map kept in a small owner-only JSON file, pruned to
 * {@link DELIVERED_RETENTION_MS} and {@link DELIVERED_MAX_ENTRIES} on load and
 * on every save. A missing or unreadable file starts empty: these files only
 * suppress repeats that Pub/Sub's exactly-once delivery already mostly
 * prevents.
 */
export function openTimedJsonMap<V>(options: TimedJsonMapOptions<V>): {
  readonly entries: Map<string, V>;
  save(): void;
} {
  const now = options.now ?? Date.now;
  const entries = new Map<string, V>(read(options));
  const prune = () => {
    const at = now();
    for (const [id, value] of entries) {
      if (at - options.at(value) > DELIVERED_RETENTION_MS) entries.delete(id);
    }
    if (entries.size <= DELIVERED_MAX_ENTRIES) return;
    const oldest = [...entries].sort(
      (a, b) => options.at(a[1]) - options.at(b[1]),
    );
    for (const [id] of oldest.slice(0, entries.size - DELIVERED_MAX_ENTRIES)) {
      entries.delete(id);
    }
  };
  prune();
  return {
    entries,
    save: () => {
      prune();
      writeJsonAtomic(options.filePath, {
        version: 1,
        [options.field]: Object.fromEntries(entries),
      });
    },
  };
}

function read<V>(options: TimedJsonMapOptions<V>): [string, V][] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(options.filePath, 'utf8'));
  } catch {
    return [];
  }
  const field =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)[options.field]
      : undefined;
  if (typeof field !== 'object' || field === null) return [];
  return Object.entries(field).filter((entry): entry is [string, V] =>
    options.isValid(entry[1]),
  );
}
