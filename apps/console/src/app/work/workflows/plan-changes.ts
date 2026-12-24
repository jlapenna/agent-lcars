import type { SessionPlan } from '@agent-lcars/telemetry';

function entries(plan: SessionPlan) {
  const seen = new Map<string, number>();
  const values = new Map<string, { name: string; status: string }>();
  function add(parts: string[], name: string, status: string) {
    const key = JSON.stringify(parts);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    values.set(key + occurrence, { name, status: status.replace('_', ' ') });
  }
  for (const s of plan.steps)
    add(
      ['step', s.section ?? '', s.title],
      s.section ? s.section + ' / ' + s.title : s.title,
      s.status,
    );
  for (const p of plan.proofs ?? [])
    add(['proof', p.kind, p.label], p.label, p.status);
  return values;
}

export function planChanges(before: SessionPlan, after: SessionPlan) {
  const earlier = entries(before);
  const latest = entries(after);
  const changes: string[] = [];
  for (const [key, { name, status }] of latest) {
    const old = earlier.get(key);
    if (old && old.status !== status)
      changes.push(name + ' · ' + old.status + ' → ' + status);
    if (!old && !before.truncated)
      changes.push(name + ' · added (' + status + ')');
  }
  if (!after.truncated)
    for (const [key, { name }] of earlier)
      if (!latest.has(key)) changes.push(name + ' · removed');
  return changes;
}
