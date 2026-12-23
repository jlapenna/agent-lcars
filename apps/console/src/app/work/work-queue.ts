import { isSourceManagedWork } from '@agent-lcars/work';
import { type ItemView, latestRun } from '@agent-lcars/work/derive';

export const groups = [
  ['all', 'Overview'],
  ['review', 'Needs you'],
  ['active', 'In progress'],
  ['finished', 'Results'],
] as const;
export type Queue = (typeof groups)[number][0];

export function queueName(value?: string) {
  return groups.find(([id]) => id === value)?.[0] ?? 'all';
}

export function homeLink(repo?: string, queue: Queue = 'all', focus?: string) {
  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (queue !== 'all') params.set('queue', queue);
  if (focus) params.set('focus', focus);
  return params.size ? '/work?' + params : '/work';
}

export function queueEntry(item: ItemView) {
  const run = latestRun(item.runs);
  const managed = isSourceManagedWork({ origin: item.origin, spec: item.spec });
  const canAnswer = !managed && item.spec.pipeline !== 'goose';
  const group =
    item.state === 'parked' || item.state === 'failed'
      ? 'review'
      : item.state === 'running'
        ? 'active'
        : 'finished';
  const label = {
    parked: canAnswer ? 'Waiting for input' : 'Parked',
    failed: 'Run failed',
    running: 'In progress',
    done: run?.result?.summary === 'report' ? 'Report' : 'Completed',
    canceled: 'Canceled',
  }[item.state];
  return { item, run, managed, canAnswer, group, label };
}

export function workQueue(items: ItemView[], queue: Queue) {
  const entries = items
    .map(queueEntry)
    .sort(
      (a, b) =>
        Number(b.group === 'review' && b.canAnswer) -
          Number(a.group === 'review' && a.canAnswer) ||
        b.item.updatedAt.localeCompare(a.item.updatedAt),
    );
  return groups
    .slice(1)
    .filter(([key]) => queue === 'all' || queue === key)
    .map(([key, title]) => ({
      key,
      title,
      rows: entries.filter((entry) => entry.group === key),
    }))
    .filter((group) => group.rows.length);
}
