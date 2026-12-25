import {
  isElisionDivider,
  type TranscriptElisionDivider,
  type TranscriptTimelineEvent as Event,
} from '@agent-lcars/telemetry';

import { sessionTrajectory } from './session-trajectory';

export type TimelineEntry = Event | TranscriptElisionDivider;
export function loadedEvents(entries: TimelineEntry[]): Event[] {
  return entries.flatMap((entry) =>
    isElisionDivider(entry) ? entry.events : [entry],
  );
}

export type TimelineRow = {
  subagentStart?: boolean;
  event: Event;
  tool?: string;
  failure: boolean;
  depth: number;
};

export function timelineRows(events: Event[]) {
  const rows: TimelineRow[] = [];
  function visit(items: Event[], depth: number) {
    const pending = new Map<string | number, string | undefined>();
    for (const event of items) {
      if (event.kind === 'sidechain-group') {
        const start = rows.length;
        visit(event.events, depth + 1);
        if (rows[start]) rows[start].subagentStart = true;
        continue;
      }
      let tool: string | undefined;
      if (event.kind === 'tool_use') {
        tool = event.name;
        const id = event.callId || rows.length;
        pending.set(id, pending.has(id) ? undefined : tool);
      } else if (event.kind === 'tool_result') {
        const key =
          event.callId ||
          (pending.size === 1 ? pending.keys().next().value : undefined);
        if (key !== undefined) {
          tool = pending.get(key);
          pending.delete(key);
        }
      } else if (event.kind === 'result') pending.clear();
      rows.push({
        event,
        tool,
        depth,
        failure:
          (event.kind === 'tool_result' || event.kind === 'result') &&
          !!event.isError,
      });
    }
  }
  visit(events, 0);
  return rows;
}

export function matchesRow(
  { event, tool }: TimelineRow,
  query: string,
  toolFilter: string,
) {
  if (toolFilter && tool !== toolFilter) return false;
  const text =
    event.kind === 'text'
      ? event.text
      : event.kind === 'tool_result'
        ? event.content
        : event.kind === 'tool_use'
          ? event.inputJson
          : event.kind === 'result'
            ? event.subtype
            : '';
  return (
    !query ||
    text.toLowerCase().includes(query) ||
    !!tool?.toLowerCase().includes(query)
  );
}

const namespace = 'net.jlapenna.lcars';
function cleanTime(value?: string) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function exportAtif(
  events: Event[],
  agent: string,
  sessionId: string,
  partial: boolean,
) {
  const doc = sessionTrajectory(events, true);
  if (!doc) throw new Error('Could not export loaded events');
  const entries = doc.trajectories;
  const unpaired = entries.some((entry) =>
    entry.steps.some((step) => step.extensions?.[namespace]?.['unpaired']),
  );
  const lines: string[] = [];
  function write(row: unknown) {
    lines.push(JSON.stringify(row));
  }
  write({
    type: 'meta',
    meta: { schema_version: 'ATIF-v2.0', document_type: 'trajectories' },
  });
  write({
    type: 'session',
    session_id: sessionId,
    session: {
      extensions: {
        [namespace]: { partial, source: 'loaded-events', unpaired },
      },
    },
  });
  for (const entry of entries) {
    const ids = { session_id: sessionId, trajectory_id: entry.trajectory_id };
    write({
      type: 'trajectory',
      ...ids,
      trajectory: { ...entry.trajectory, agent: { name: agent } },
    });
    for (const step of entry.steps) {
      write({
        type: 'step',
        ...ids,
        step: {
          ...step,
          start_time: cleanTime(step.start_time),
          actions: step.actions?.map((action) => ({
            ...action,
            start_time: cleanTime(action.start_time),
            end_time: cleanTime(action.end_time),
          })),
        },
      });
    }
  }
  return lines.join('\n') + '\n';
}

export function downloadAtif(text: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: 'application/x-ndjson' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'session.atif.jsonl';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
