import type { ItemTimelineEvent } from '@agent-lcars/work';
import { useEffect, useState } from 'react';

import type { JobOccurrence } from '@/lib/repository-job-store';

import { ItemTimeline } from '../../item/item-timeline';
import { getItem } from '../actions';

type History = NonNullable<Awaited<ReturnType<typeof getItem>>[1]>;

function jobEvents(occurrence: JobOccurrence, history?: History | null) {
  const {
    createdAt,
    trigger,
    skipped,
    fallbackOf,
    fallbackProfiles,
    profile,
    reconciledAt,
    successful,
  } = occurrence;
  const source = trigger === 'manual' ? 'Manual' : 'Scheduled';
  if (skipped)
    return [
      {
        at: createdAt,
        label: source + ' job skipped',
        detail: 'Another run was already active.',
      },
    ];

  const events: ItemTimelineEvent[] = [];
  if (fallbackOf) {
    const previous = fallbackProfiles?.at(-1);
    events.push({
      at: createdAt,
      label: 'Job profile fallback',
      detail: `The ${trigger === 'manual' ? 'manual' : 'scheduled'} run retried with ${profile.name}${previous ? ' after ' + previous : ''}.`,
    });
  } else events.push({ at: createdAt, label: source + ' job requested' });
  for (const event of history?.timeline ?? []) events.push(event);
  if (reconciledAt && successful !== undefined)
    events.push({
      at: reconciledAt,
      label: successful ? 'Job succeeded' : 'Job unsuccessful',
    });
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function JobRunTimeline({
  occurrence,
  workHref,
  title,
}: {
  occurrence: JobOccurrence;
  workHref: string;
  title: string;
}) {
  const { workId, skipped } = occurrence;
  const [history, setHistory] = useState<History | null>();
  useEffect(() => {
    if (skipped) return;
    let active = true;
    void getItem({ id: workId, timeline: 'full' })
      .then(([error, item]) => {
        if (active)
          setHistory(
            !error && item?.id === workId && item.timeline ? item : null,
          );
      })
      .catch(() => {
        if (active) setHistory(null);
      });
    return () => {
      active = false;
    };
  }, [workId, skipped]);

  return (
    <>
      <ItemTimeline
        events={jobEvents(occurrence, history)}
        title={title}
        runs={history?.runs ?? []}
        hasConversation={Boolean(history)}
        waitingRunId={
          history?.state === 'parked' ? history.runs.at(-1)?.runId : undefined
        }
        workHref={workHref}
      />
      {!skipped && history === undefined && (
        <p role="status">Loading Work history…</p>
      )}
      {history === null && (
        <p role="status">
          Work history is unavailable. Only job events are shown.
        </p>
      )}
    </>
  );
}
