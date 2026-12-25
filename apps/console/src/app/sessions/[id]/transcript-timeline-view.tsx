import type {
  TranscriptElisionDivider,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import { isElisionDivider } from '@agent-lcars/telemetry';
import { Alert, Box, Button, Stack, Text } from '@mantine/core';
import { useState } from 'react';

import { ConsoleMarkdown } from '../../console-markdown';
import { Eyebrow } from '../../eyebrow';
import { toolArguments } from './session-trajectory';

/** Characters of a long message shown before its expander. The full message is
 * always in the page; this only sets how much is visible while collapsed. */
export const TRANSCRIPT_PREVIEW_CHARS = 2000;

const ROLE_BORDER_COLOR: Record<'user' | 'assistant', string> = {
  user: 'var(--mantine-color-blue-5)',
  assistant: 'var(--mantine-color-gray-5)',
};

function toolPreview(input: string) {
  const args = toolArguments(input);
  const value =
    args['command'] ??
    args['cmd'] ??
    args['CommandLine'] ??
    args['file_path'] ??
    args['filePath'] ??
    args['path'] ??
    args['AbsolutePath'] ??
    args['patch'] ??
    args['patchText'] ??
    args['input'];
  if (typeof value !== 'string') return;
  return value.length > 160 ? value.slice(0, 160) + '…' : value;
}

export function TranscriptEventView({
  event,
}: {
  event: TranscriptTimelineEvent;
}) {
  switch (event.kind) {
    case 'text':
      return (
        <Box
          p="xs"
          style={{
            borderLeft: `3px solid ${ROLE_BORDER_COLOR[event.role]}`,
            background: 'var(--mantine-color-default-hover)',
          }}
        >
          <Eyebrow>{event.role}</Eyebrow>
          {event.text.length <= TRANSCRIPT_PREVIEW_CHARS ? (
            <Box fz="sm">
              <ConsoleMarkdown hideImages>{event.text}</ConsoleMarkdown>
            </Box>
          ) : (
            <Box className="lcars-transcript-long">
              <Box
                fz="sm"
                className="lcars-transcript-preview"
                data-testid="transcript-preview"
              >
                <ConsoleMarkdown hideImages>
                  {`${event.text.slice(0, TRANSCRIPT_PREVIEW_CHARS)}…`}
                </ConsoleMarkdown>
              </Box>
              <details
                className="lcars-disclosure lcars-transcript-disclosure"
                data-testid="transcript-full-text"
              >
                <summary className="lcars-disclosure__summary">
                  <Text size="xs" c="dimmed" component="span">
                    Show full message (
                    {event.text.length.toLocaleString('en-US')} characters)
                  </Text>
                </summary>
                <Box fz="sm">
                  <ConsoleMarkdown hideImages>{event.text}</ConsoleMarkdown>
                </Box>
              </details>
            </Box>
          )}
        </Box>
      );

    case 'tool_use':
      return (
        <details className="lcars-disclosure lcars-transcript-disclosure">
          <summary className="lcars-disclosure__summary">
            <Text size="xs" c="dimmed" component="span">
              tool: {event.name}
            </Text>
            <code className="lcars-command-preview">
              {toolPreview(event.inputJson)}
            </code>
          </summary>
          <Box
            component="pre"
            p="xs"
            fz="xs"
            style={{
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              overflow: 'auto',
              maxHeight: '24rem',
            }}
          >
            {event.inputJson}
          </Box>
        </details>
      );

    case 'tool_result':
      return (
        <details
          data-failed={event.isError || undefined}
          className="lcars-disclosure lcars-transcript-disclosure"
        >
          <summary className="lcars-disclosure__summary">
            <Text size="xs" c="dimmed" component="span">
              tool result
            </Text>
            <Text
              component="span"
              size="xs"
              c={event.isError ? 'red' : 'dimmed'}
            >
              {event.isError ? 'Failed · ' : ''}
              {event.content.length.toLocaleString('en-US')} characters
            </Text>
          </summary>
          <Box
            component="pre"
            p="xs"
            fz="xs"
            style={{
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              overflow: 'auto',
              maxHeight: '24rem',
            }}
          >
            {event.content}
          </Box>
        </details>
      );

    case 'result':
      return (
        <Alert
          color={
            event.isError
              ? 'red'
              : event.subtype === 'interrupted'
                ? 'gray'
                : 'green'
          }
          variant="light"
          data-testid="transcript-result-banner"
        >
          Result: {event.subtype}
          {event.isError ? ' (error)' : ''}
        </Alert>
      );

    case 'sidechain-group':
      return (
        <details
          className="lcars-disclosure lcars-transcript-disclosure"
          data-testid="transcript-sidechain-group"
        >
          <summary className="lcars-disclosure__summary">
            <Text size="xs" c="dimmed" component="span">
              subagent activity ({event.events.length} events)
            </Text>
          </summary>
          <Stack gap={4} mt="xs" pl="md">
            {event.events.map((nested, i) => (
              <TranscriptEventView key={i} event={nested} />
            ))}
          </Stack>
        </details>
      );
  }
}

// Defer parsing Markdown and mounting the middle of large archives until expanded.
function ElidedEvents({ entry }: { entry: TranscriptElisionDivider }) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(100);
  return (
    <details
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="lcars-disclosure lcars-transcript-disclosure"
      data-testid="transcript-elision"
    >
      <summary className="lcars-disclosure__summary">
        <Text size="xs" c="dimmed" component="span">
          Show {entry.elidedCount} more events
        </Text>
      </summary>
      {open && (
        <Stack gap="xs" mt="xs">
          {entry.events.slice(0, count).map((nested, j) => (
            <TranscriptEventView key={j} event={nested} />
          ))}
          {entry.events.length > count && (
            <Button
              size="xs"
              variant="default"
              onClick={() => setCount(count + 100)}
            >
              Show next {Math.min(100, entry.events.length - count)}{' '}
              {entry.events.length - count === 1 ? 'event' : 'events'}
            </Button>
          )}
        </Stack>
      )}
    </details>
  );
}

/**
 * Renders a parsed transcript timeline (see @agent-lcars/telemetry's
 * transcript-timeline.ts) turn by turn. Long messages, tool blocks and the
 * middle of a single-page timeline render collapsed behind native disclosures.
 */
export function TranscriptTimelineView({
  events,
  warning,
  embedded = false,
  hasMore = false,
}: {
  events: (TranscriptTimelineEvent | TranscriptElisionDivider)[];
  warning?: string;
  embedded?: boolean;
  hasMore?: boolean;
}) {
  return (
    <Stack gap="xs" data-testid={embedded ? undefined : 'transcript-timeline'}>
      {warning && (
        <Text size="xs" c="orange" data-testid="transcript-warning">
          {warning}
        </Text>
      )}
      {events.length === 0 && !warning && !hasMore && (
        <Text size="sm" c="dimmed">
          No transcript events.
        </Text>
      )}
      {events.map((entry, i) =>
        isElisionDivider(entry) ? (
          <ElidedEvents key={`elision-${i}`} entry={entry} />
        ) : (
          <TranscriptEventView key={i} event={entry} />
        ),
      )}
    </Stack>
  );
}
