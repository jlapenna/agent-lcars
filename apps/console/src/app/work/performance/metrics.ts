import type { Outcome } from '@/lib/factory';
import type { SpendDeliverable } from '@/lib/session-spend';

export const week = 7 * 86400000;
const percent = (n: number, d: number) =>
  d ? Math.round((100 * n) / d) : undefined;

export function metrics(
  rows: Outcome[],
  spend: SpendDeliverable[],
  until: number,
) {
  const window = rows.filter(
    (r) => Date.parse(r.at) > until - week && Date.parse(r.at) <= until,
  );
  const deliveries = window
    .filter((r) => r.kind === 'delivery')
    .filter((d) => d.total);
  const verified = deliveries.filter((d) => d.passed === d.total);
  const keys = new Set(
    verified.map((d) => d.repo.toLowerCase() + '#' + d.number),
  );
  const prices = spend.filter(
    (p) =>
      keys.has(p.key) &&
      p.status === 'merged' &&
      p.unpricedShares === 0 &&
      p.sessions > 0,
  );
  const estimated = prices.reduce((sum, p) => sum + p.estimatedCostUsd, 0);
  const firstVerified = verified.filter((d) => d.first).length;
  const total = deliveries.reduce((sum, d) => sum + (d.total ?? 0), 0);
  const passed = deliveries.reduce((sum, d) => sum + (d.passed ?? 0), 0);
  const groups = window
    .filter((r) => r.kind === 'group')
    .filter((g) => g.members.length > 1);
  const diagnosed = groups.filter((g) => g.diagnosis);
  const earliestDay = new Map<string, string>();
  for (const row of rows) {
    if (row.kind !== 'group' || row.members.length < 2) continue;
    const day = row.at.slice(0, 10);
    if (day < (earliestDay.get(row.signature) ?? '\uffff'))
      earliestDay.set(row.signature, day);
  }
  const repeated = diagnosed.filter(
    (g) => (earliestDay.get(g.signature) ?? '') < g.at.slice(0, 10),
  );
  return {
    deliveries: deliveries.length,
    verified: verified.length,
    priced: prices.length,
    estimated,
    cost: prices.length
      ? (estimated + prices.reduce((sum, p) => sum + p.reportedCostUsd, 0)) /
        prices.length
      : undefined,
    firstVerified,
    first: percent(firstVerified, deliveries.length),
    coverage: percent(passed, total),
    passed,
    total,
    interventions: deliveries.length
      ? deliveries.reduce((n, d) => n + (d.interventions ?? 0), 0) /
        deliveries.length
      : undefined,
    recurrence: percent(repeated.length, diagnosed.length),
    recovery: percent(
      groups.filter(
        (g) => g.state === 'recovered' && g.succeeded === g.members.length,
      ).length,
      groups.length,
    ),
    groups: groups.length,
    diagnosed: diagnosed.length,
  };
}
