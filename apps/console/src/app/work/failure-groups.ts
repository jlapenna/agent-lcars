import { workRepository } from '@agent-lcars/work';
import { type ItemView, latestRun } from '@agent-lcars/work/derive';

function scheduledJob(item: ItemView) {
  const repo = workRepository(item.spec);
  const suffix = ' · ' + repo;
  if (
    item.origin.channel !== 'cron' ||
    !repo ||
    !item.spec.title.endsWith(suffix)
  )
    return;
  const name = item.spec.title.slice(0, -suffix.length);
  if (!name) return;
  return {
    repo,
    name,
    family: name.replace(/-\d+$/u, ''),
    day: item.createdAt.slice(0, 10),
  };
}

export function failureGroups(items: ItemView[]) {
  const buckets = new Map<
    string,
    {
      day: string;
      family: string;
      pipeline: string;
      message: string;
      members: ItemView[];
    }
  >();
  for (const item of items) {
    if (item.state !== 'failed') continue;
    const job = scheduledJob(item);
    const run = latestRun(item.runs);
    const message = run?.result?.message?.trim().replace(/\s+/gu, ' ');
    if (!job || !run || !message) continue;
    const { day, family } = job;
    const { pipeline } = run;
    const key = JSON.stringify([
      day,
      family,
      pipeline,
      run.result?.summary,
      message,
    ]);
    const bucket = buckets.get(key) ?? {
      day,
      family,
      pipeline,
      message,
      members: [],
    };
    bucket.members.push(item);
    buckets.set(key, bucket);
  }
  return [...buckets.values()]
    .filter((b) => b.members.length > 1)
    .map((b) => {
      const jobs = new Set(b.members.map((i) => i.spec.title));
      const previous = items.filter(
        (i) =>
          jobs.has(i.spec.title) &&
          scheduledJob(i) &&
          i.createdAt.slice(0, 10) < b.day,
      );
      const lastDay = previous
        .map((i) => i.createdAt.slice(0, 10))
        .sort()
        .at(-1);
      return {
        ...b,
        repositories: new Set(b.members.map((i) => workRepository(i.spec)))
          .size,
        previous: previous.filter(
          (i) => lastDay && i.createdAt.startsWith(lastDay),
        ),
        lastDay,
      };
    });
}
export type FailureGroup = ReturnType<typeof failureGroups>[number];

export function recentQueue(items: ItemView[], review: boolean) {
  const recent = review ? items : items.slice(0, 50);
  const visible = new Set(recent.map((i) => i.id));
  const grouped = new Map<string, FailureGroup>();
  for (const group of failureGroups(items)) {
    if (group.members.some((i) => visible.has(i.id))) {
      for (const i of group.members) grouped.set(i.id, group);
    }
  }
  return {
    grouped,
    items: items.filter((i) => visible.has(i.id) || grouped.has(i.id)),
  };
}
