'use client';

import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import { Anchor, Text, VisuallyHidden } from '@mantine/core';
import { useState } from 'react';

import { formatDuration } from '../format';
import { OpsPanel, StateMark, type StateTone } from '../ops-primitives';

const outcomes = new Map<string, StateTone>([
  ['Run succeeded', 'ok'],
  ['Run failed', 'fail'],
  ['Run lost', 'fail'],
  ['Run canceled', 'idle'],
  ['Run superseded', 'idle'],
  ['Waiting for dependent work', 'warn'],
  ['Waiting for a reply', 'warn'],
]);

type Group = { key: string; events: ItemTimelineEvent[] };

function clusterEvents(events: ItemTimelineEvent[]) {
  const days = new Map<string, Group[]>();
  let groups: Group[] = [];
  let previousRun = -1;
  for (const [index, event] of events.entries()) {
    const at = event.at.endsWith('Z')
      ? event.at
      : new Date(event.at).toISOString();
    const day = at.slice(0, 10);
    if (!days.has(day)) {
      groups = [];
      days.set(day, groups);
      previousRun = -1;
    }
    const previous = groups[previousRun];
    // Only include item observations bracketed by this run. A late
    // observation after a different run always starts another group.
    if (event.runId && previous?.events[0].runId === event.runId) {
      for (const item of groups.splice(previousRun + 1))
        previous.events.push(...item.events);
      previous.events.push({ ...event, at });
    } else {
      if (event.runId) previousRun = groups.length;
      groups.push({
        key: `${index}/${at}/${event.runId}`,
        events: [{ ...event, at }],
      });
    }
  }
  return days;
}

function elapsed(start: string, end: string) {
  const ms = Date.parse(end) - Date.parse(start);
  return ms > 0 && ms < 1000 ? '<1s' : formatDuration(ms / 1000);
}

function Clock({ at, compact = false }: { at: string; compact?: boolean }) {
  return (
    <time dateTime={at}>
      {compact ? at.slice(11, 19) : at.slice(11).replace(/(?:\.000)?Z$/, '')}
    </time>
  );
}

function Description({
  event,
  nested = false,
}: {
  event: ItemTimelineEvent;
  nested?: boolean;
}) {
  const detail = [nested && !event.runId && 'Item', event.detail]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className="timeline-description">
      <strong>{event.label}</strong>
      {detail && <span className="timeline-info">{detail}</span>}
    </span>
  );
}

function TimelineGroup({
  events,
  open,
  toggle,
}: {
  events: ItemTimelineEvent[];
  open: boolean;
  toggle: () => void;
}) {
  const first = events[0];
  const last = events[events.length - 1];
  const run =
    first.runId && `Run ${parseRunGeneration(first.runId) ?? first.runId}`;
  const multiple = events.length > 1;
  const outcome = events.filter((event) => outcomes.has(event.label)).at(-1);
  const trigger =
    events.find((event) => event.runId && event.label !== 'Source observed') ??
    first;
  const status = outcome?.label.replace(/^Run (.)/, (_, initial: string) =>
    initial.toUpperCase(),
  );
  return (
    <li>
      <div className="timeline-row">
        <Clock at={first.at} compact={multiple} />
        {first.runId && (
          <Anchor
            size="sm"
            href={`#run-${encodeURIComponent(first.runId)}`}
            title={first.runId}
          >
            {run}
          </Anchor>
        )}
        {multiple ? (
          <button
            type="button"
            className="timeline-toggle"
            aria-expanded={open}
            onClick={toggle}
          >
            <VisuallyHidden>{run} </VisuallyHidden>
            <span className="timeline-label">
              {trigger !== outcome && trigger.label}
            </span>
            {outcome && (
              <StateMark tone={outcomes.get(outcome.label) ?? 'neutral'}>
                {status}
              </StateMark>
            )}
            <span
              className="timeline-elapsed"
              title="First to last recorded event"
            >
              {elapsed(first.at, last.at)}
            </span>
            <span className="timeline-count">{events.length} events</span>
          </button>
        ) : (
          <Description event={first} />
        )}
      </div>
      {multiple && open && (
        <ol>
          {events.map((event, i) => (
            <li key={i} className="timeline-row timeline-step">
              <Clock at={event.at} />
              <Description event={event} nested />
              {i > 0 &&
                Date.parse(event.at) - Date.parse(events[i - 1].at) >= 1000 && (
                  <span className="timeline-elapsed">
                    +{elapsed(events[i - 1].at, event.at)}
                  </span>
                )}
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

const dayFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

export function ItemTimeline({ events }: { events: ItemTimelineEvent[] }) {
  const [expanded, setExpanded] = useState(new Set<string>());
  function toggle(key: string) {
    const next = new Set(expanded);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setExpanded(next);
  }
  const days = clusterEvents(events);
  const keys = [...days.values()]
    .flat()
    .filter((group) => group.events.length > 1)
    .map((group) => group.key);
  const all = keys.every((key) => expanded.has(key));
  return (
    <OpsPanel
      title="Timeline"
      count={`${events.length} event${events.length === 1 ? '' : 's'}`}
      aria-label="Timeline"
      actions={
        keys.length > 1 && (
          <button
            className="timeline-all"
            type="button"
            onClick={() => setExpanded(new Set(all ? [] : keys))}
          >
            {all ? 'Collapse all' : 'Expand all'}
          </button>
        )
      }
    >
      {events.length === 0 ? (
        <Text size="sm" c="dimmed">
          No events recorded.
        </Text>
      ) : (
        <div className="item-timeline">
          {[...days].map(([day, groups]) => (
            <div key={day}>
              <h3 className="timeline-day">
                {dayFormat.format(new Date(day))} · UTC
              </h3>
              <ol className="timeline-track">
                {groups.map(({ events, key }) => (
                  <TimelineGroup
                    key={key}
                    events={events}
                    open={expanded.has(key)}
                    toggle={() => toggle(key)}
                  />
                ))}
              </ol>
            </div>
          ))}
        </div>
      )}
    </OpsPanel>
  );
}
