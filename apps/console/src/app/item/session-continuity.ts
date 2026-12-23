import type { ItemTimelineEvent } from '@agent-lcars/work';

// Select the strongest receipt even when two clocks coincide or arrive
// out of order. Keep the original events for the timeline's event log.
const stages = [
  'Session resume requested',
  'Session archive restored',
  'Session restore failed',
  'Resumed the previous session',
  'Started fresh by request',
  'Started fresh',
];

export function sessionContinuity(events: ItemTimelineEvent[]) {
  const byRun = new Map<string, ItemTimelineEvent>();
  for (const event of events) {
    if (!event.runId) continue;
    const rank = stages.indexOf(event.label);
    if (rank < 0) continue;
    const prior = byRun.get(event.runId);
    if (!prior || rank >= stages.indexOf(prior.label))
      byRun.set(event.runId, event);
  }
  return byRun;
}

export function sessionExplanation({ label, detail }: ItemTimelineEvent) {
  return label === 'Session resume requested'
    ? 'Restore unconfirmed.'
    : label === 'Session archive restored'
      ? 'Activity in the previous session is unconfirmed.'
      : detail;
}
