'use client';

import './trajectory.css';

import type {
  TranscriptElisionDivider,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import { TrajectoryTreeTranscript } from '@assistant-ui/trajectory/react/tree';
import { Button, Stack, Text } from '@mantine/core';
import { Component, type ReactNode, useEffect, useMemo, useState } from 'react';

import { createTreeBuilder, sessionTrajectory } from './session-trajectory';
import { TranscriptTimelineView } from './transcript-timeline-view';

type Props = {
  events: (TranscriptTimelineEvent | TranscriptElisionDivider)[];
  warning?: string;
  hasMore?: boolean;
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
  return <TrajectoryTreeTranscript className="lcars-trajectory" tree={tree} />;
}

function TimelineContent({ events }: Props) {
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
}

export function SessionTimeline(props: Props) {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const [original, setOriginal] = useState(false);
  const fallback = <TranscriptTimelineView {...props} />;
  if (!props.events.length) return fallback;
  return (
    <Stack gap="xs">
      <Button
        disabled={!hydrated}
        size="compact-sm"
        variant="default"
        style={{ alignSelf: 'start' }}
        onClick={() => setOriginal(!original)}
      >
        {original ? 'Show timeline' : 'Original events'}
      </Button>
      {original ? (
        fallback
      ) : (
        <TimelineBoundary fallback={fallback}>
          <Stack
            gap="xs"
            data-testid="transcript-timeline"
            style={{ minWidth: 0 }}
          >
            {props.warning && (
              <Text size="xs" c="orange" data-testid="transcript-warning">
                {props.warning}
              </Text>
            )}
            <TimelineContent events={props.events} />
          </Stack>
        </TimelineBoundary>
      )}
    </Stack>
  );
}
