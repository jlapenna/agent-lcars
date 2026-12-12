import 'server-only';

import { getAgentTelemetryReaderFirestore } from '@agent-lcars/telemetry/server';
import { z } from 'zod';

const quotaWindow = z.object({
  provider: z.enum(['anthropic', 'openai']),
  scope: z.enum(['all', 'fable']),
  window: z.enum(['five_hour', 'seven_day']),
  usedRatio: z.number().nonnegative().optional(),
  observedAt: z.iso.datetime(),
  resetsAt: z.iso.datetime().optional(),
});

const snapshot = z.object({
  version: z.literal(1),
  windows: z.array(quotaWindow).max(6),
});
const freshForMs = 5 * 60 * 1_000;

export function readQuotaWindows(value: unknown, now: number) {
  const parsed = snapshot.safeParse(value);
  if (!parsed.success) return [];
  const windows = parsed.data.windows.filter(
    ({ provider, scope }) => scope === 'all' || provider === 'anthropic',
  );
  const keys = windows.map(
    ({ provider, scope, window }) => `${provider}/${scope}/${window}`,
  );
  if (new Set(keys).size !== keys.length) return [];
  return windows.map((row) => {
    const observed = Date.parse(row.observedAt);
    const staleAt = Math.min(
      observed + freshForMs,
      row.resetsAt === undefined ? Infinity : Date.parse(row.resetsAt),
    );
    return {
      ...row,
      staleAt,
      stale: observed > now + 30_000 || now >= staleAt,
    };
  });
}

export async function getQuotaWindows() {
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    const doc = await firestore
      .collection('provider-quota')
      .doc('current')
      .get();
    return readQuotaWindows(doc.data(), Date.now());
  } catch {
    return [];
  }
}
