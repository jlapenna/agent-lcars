'use client';

import './trajectory.css';

import type {
  TranscriptElisionDivider,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import {
  Button,
  Group,
  NativeSelect,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import {
  Component,
  memo,
  type ReactNode,
  type Ref,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { SessionOutline } from './session-outline';
import { createTreeBuilder, sessionTrajectory } from './session-trajectory';
import {
  downloadAtif,
  exportAtif,
  loadedEvents,
  matchesRow,
  timelineRows,
} from './timeline-tools';
import { TrajectorySections } from './trajectory-sections';
import {
  TranscriptEventView,
  TranscriptTimelineView,
} from './transcript-timeline-view';

const MATCH_PAGE_SIZE = 12;

type Props = {
  events: (TranscriptTimelineEvent | TranscriptElisionDivider)[];
  warning?: string;
  hasMore?: boolean;
  agent?: string;
  sessionId?: string;
  partial?: boolean;
  live?: boolean;
  windowStart?: string;
  searchRef?: Ref<HTMLInputElement>;
  linkedTurn?: TranscriptTimelineEvent;
  linkedWindow?: boolean;
  onClearTurn?: () => void;
};

class TimelineBoundary extends Component<{
  children: ReactNode;
  fallback: ReactNode;
}> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function Conversation({ events }: { events: TranscriptTimelineEvent[] }) {
  const [build] = useState(createTreeBuilder);
  const tree = useMemo(() => {
    const document = sessionTrajectory(events);
    return document ? build(document) : undefined;
  }, [events, build]);
  if (!tree) return <TranscriptTimelineView embedded events={events} />;
  return <TrajectorySections tree={tree} />;
}

const TimelineContent = memo(function TimelineContent({ events }: Props) {
  const parts: ReactNode[] = [];
  let batch: TranscriptTimelineEvent[] = [];
  function flush() {
    if (batch.length)
      parts.push(<Conversation key={parts.length} events={batch} />);
    batch = [];
  }
  for (const event of events) {
    if (event.kind === 'result' || event.kind === 'elision') {
      flush();
      parts.push(
        <TranscriptTimelineView embedded key={parts.length} events={[event]} />,
      );
    } else batch.push(event);
  }
  flush();
  return parts;
});

export function SessionTimeline(props: Props) {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const [original, setOriginal] = useState(false);
  const [search, setSearch] = useState('');
  const [tool, setTool] = useState('');
  const [failure, setFailure] = useState<number>();
  const [following, setFollowing] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const events = useMemo(() => loadedEvents(props.events), [props.events]);
  const rows = useMemo(() => timelineRows(events), [events]);
  const tools = useMemo(
    () =>
      Array.from(
        new Set(rows.flatMap((row) => (row.tool ? [row.tool] : []))),
      ).sort(),
    [rows],
  );
  const query = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      query || tool ? rows.filter((row) => matchesRow(row, query, tool)) : rows,
    [rows, query, tool],
  );
  const failures = filtered.filter((row) => row.failure);
  const [jump, setJump] = useState<{
    index: number;
    windowStart?: string;
    depth: number;
    event: TranscriptTimelineEvent;
  }>();
  // Live updates reparse the file. Keep the selected position only while
  // both the window and the record at that position remain unchanged.
  const current = jump && rows[jump.index];
  const validJump =
    jump &&
    current &&
    jump.windowStart === props.windowStart &&
    jump.depth === current.depth &&
    (current.event === jump.event ||
      JSON.stringify(current.event) === JSON.stringify(jump.event));
  if (jump && (!validJump || props.linkedTurn)) setJump(undefined);
  const linkedIndex = props.linkedTurn
    ? rows.findIndex((row) => row.event === props.linkedTurn)
    : validJump
      ? jump.index
      : -1;
  const linked = rows[linkedIndex];
  const selected =
    linked ?? (failure === undefined ? undefined : failures[failure]);
  const [limit, setLimit] = useState(MATCH_PAGE_SIZE);
  const [context, setContext] = useState<{
    event: TranscriptTimelineEvent;
    radius: number;
  }>();
  const focusedEvent =
    props.linkedTurn ?? (linked ? jump?.event : selected?.event);
  const radius =
    focusedEvent && context?.event === focusedEvent ? context.radius : 2;
  const start = Math.max(0, linkedIndex - radius);
  const visible = linked
    ? rows.slice(start, linkedIndex + radius + 1)
    : selected
      ? [selected]
      : filtered.slice(0, limit);
  const partial = !!(props.hasMore || props.partial || props.warning);
  const narrowed = !!(tool || query || selected);
  useEffect(() => {
    if (!following) return;
    end.current?.scrollIntoView?.({ block: 'end' });
    const pause = () => setFollowing(false);
    window.addEventListener('wheel', pause, { passive: true });
    window.addEventListener('touchmove', pause, { passive: true });
    return () => {
      window.removeEventListener('wheel', pause);
      window.removeEventListener('touchmove', pause);
    };
  }, [following, events]);
  useEffect(() => {
    if (!focusedEvent || !target.current) return;
    target.current.querySelectorAll('details').forEach((detail) => {
      detail.open = true;
    });
    target.current.focus({ preventScroll: true });
    target.current.scrollIntoView?.({ block: 'center' });
  }, [focusedEvent, radius]);
  function clearSelection() {
    props.onClearTurn?.();
    setLimit(MATCH_PAGE_SIZE);
    setJump(undefined);
    setContext(undefined);
    setFailure(undefined);
    setFollowing(false);
  }
  function reset() {
    setSearch('');
    setTool('');
    clearSelection();
  }
  if (!props.events.length) return <TranscriptTimelineView {...props} />;
  const fallback = <TranscriptTimelineView {...props} warning={undefined} />;
  return (
    <Stack gap="xs">
      {!props.linkedWindow && (
        <Group gap="xs">
          <TextInput
            ref={props.searchRef}
            placeholder="Search loaded events"
            aria-label="Search loaded events"
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.currentTarget.value);
              clearSelection();
            }}
            style={{ minWidth: 0, flex: '1 1 14rem' }}
          />
          <NativeSelect
            aria-label="Filter by tool"
            value={tool}
            data={[{ value: '', label: 'All events' }, ...tools]}
            style={{ minWidth: 0, maxWidth: '100%' }}
            onChange={(e) => {
              setTool(e.currentTarget.value);
              clearSelection();
            }}
          />
          <Button
            variant="default"
            size="xs"
            disabled={!failures.length}
            onClick={() => {
              setJump(undefined);
              props.onClearTurn?.();
              setFollowing(false);
              setFailure(((failure ?? -1) + 1) % failures.length);
            }}
          >
            Next failure ({failures.length})
          </Button>
          <Button
            variant="default"
            size="xs"
            aria-pressed={following}
            onClick={() => {
              reset();
              setFollowing(!following);
            }}
          >
            {following ? 'Pause following' : 'Follow latest'}
          </Button>
          <Button
            disabled={!hydrated}
            size="xs"
            variant="default"
            onClick={() => {
              reset();
              setOriginal(!original);
            }}
          >
            {original ? 'Show timeline' : 'Original events'}
          </Button>
          <Button
            variant="default"
            size="xs"
            onClick={() =>
              downloadAtif(
                exportAtif(
                  events,
                  props.agent ?? 'unknown',
                  props.sessionId ?? crypto.randomUUID(),
                  partial || !!props.live,
                ),
              )
            }
          >
            {partial || props.live ? 'Export loaded ATIF' : 'Export ATIF'}
          </Button>
        </Group>
      )}
      {!props.linkedWindow && (
        <SessionOutline
          rows={rows}
          onJump={(row) => {
            reset();
            setJump({
              index: rows.indexOf(row),
              event: row.event,
              depth: row.depth,
              windowStart: props.windowStart,
            });
          }}
        />
      )}
      {(partial || props.live) && (
        <Text size="xs" c="dimmed">
          {props.linkedWindow
            ? 'Showing recent context only. Return to the timeline for filters and loaded events.'
            : `Search and export cover all ${events.length} loaded events only.`}
        </Text>
      )}
      {props.warning && (
        <Text size="xs" c="orange" data-testid="transcript-warning">
          {props.warning}
        </Text>
      )}
      {narrowed ? (
        <Stack gap="xs" data-testid="transcript-timeline">
          <Group>
            <Text size="sm" role="status">
              {linked
                ? props.linkedWindow
                  ? 'Linked message · Recent context'
                  : (props.linkedTurn ? 'Linked message' : 'Outline') +
                    ' · Event ' +
                    (linkedIndex + 1) +
                    ' of ' +
                    rows.length
                : selected
                  ? 'Failure ' + ((failure ?? 0) + 1) + ' of ' + failures.length
                  : filtered.length + ' matching events'}
            </Text>
            {linked && visible.length < rows.length && (
              <Button
                variant="default"
                size="xs"
                onClick={() =>
                  setContext({
                    event: focusedEvent ?? linked.event,
                    radius: radius + 10,
                  })
                }
              >
                Show more context
              </Button>
            )}
            <Button variant="subtle" size="xs" onClick={reset}>
              {linked ? 'Show full timeline' : 'Clear filters'}
            </Button>
          </Group>
          {visible.map((row, index) => (
            <div
              key={linked ? 'linked-' + (start + index) : index}
              ref={
                row === selected
                  ? target
                  : query
                    ? (node) => {
                        node?.querySelectorAll('details').forEach((detail) => {
                          detail.open = true;
                        });
                      }
                    : undefined
              }
              tabIndex={-1}
              aria-current={row === selected ? 'true' : undefined}
              style={
                row === linked
                  ? {
                      outline: '2px solid var(--lcars-focus)',
                      outlineOffset: 2,
                    }
                  : undefined
              }
            >
              {!!row.depth && (
                <Text size="xs" c="dimmed">
                  Subagent
                </Text>
              )}
              {row.event.kind === 'tool_result' && (
                <Text size="xs">
                  {row.tool} {row.failure ? 'failed' : 'output'}
                </Text>
              )}
              <TranscriptEventView event={row.event} />
            </div>
          ))}
          {!selected && filtered.length > limit && (
            <Button
              variant="default"
              onClick={() => setLimit(limit + MATCH_PAGE_SIZE)}
            >
              Show more matches
            </Button>
          )}
        </Stack>
      ) : original ? (
        fallback
      ) : (
        <TimelineBoundary key={props.windowStart} fallback={fallback}>
          <Stack
            gap="xs"
            data-testid="transcript-timeline"
            style={{ minWidth: 0 }}
          >
            <TimelineContent events={props.events} />
          </Stack>
        </TimelineBoundary>
      )}
      <div ref={end} />
    </Stack>
  );
}
