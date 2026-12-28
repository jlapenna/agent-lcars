import { Button, Group, NativeSelect, Stack, Text } from '@mantine/core';
import { useMemo, useState } from 'react';

import { markdownText } from '../../../lib/markdown-preview';
import { type TimelineRow } from './timeline-tools';

function landmarks(rows: TimelineRow[]) {
  const entries: { index: number; label: string; preview: string }[] = [];
  for (const [index, row] of rows.entries()) {
    const event = row.event;
    const next = rows[index + 1];
    let label: string | undefined;
    if (row.failure) label = 'Failure';
    else if (!row.depth && event.kind === 'text') {
      if (event.role === 'user') label = 'Prompt';
      else if (
        !next ||
        (!next.depth &&
          (next.event.kind === 'result' ||
            (next.event.kind === 'text' && next.event.role === 'user')))
      )
        label = 'Reply';
    }
    if (!label && !row.subagentStart) continue;
    const text =
      event.kind === 'text'
        ? markdownText(event.text)
        : event.kind === 'tool_use'
          ? event.name
          : event.kind === 'tool_result'
            ? event.content
            : event.kind === 'result'
              ? event.subtype
              : '';
    const preview = text.trimStart().slice(0, 100).replace(/\s+/gu, ' ');
    if (label) entries.push({ index, label, preview });
    if (row.subagentStart) entries.push({ index, label: 'Subagent', preview });
  }
  return entries;
}

const pageSize = 20;
export function SessionOutline({
  rows,
  onJump,
}: {
  rows: TimelineRow[];
  onJump: (row: TimelineRow) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [count, setCount] = useState(pageSize);
  const entries = useMemo(
    () =>
      open
        ? landmarks(rows).filter((entry) => !filter || filter === entry.label)
        : [],
    [open, filter, rows],
  );
  return (
    <div>
      <Button
        size="xs"
        variant="subtle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Session outline
      </Button>
      {open && (
        <Stack gap="xs" className="lcars-session-outline">
          <Group gap="xs">
            <NativeSelect
              aria-label="Outline entries"
              value={filter}
              onChange={(event) => {
                setFilter(event.currentTarget.value);
                setCount(pageSize);
              }}
              data={[
                { value: '', label: 'All entries' },
                'Prompt',
                'Reply',
                'Failure',
                'Subagent',
              ]}
            />
            <Text c="dimmed" size="xs">
              {entries.length > count ? 'Latest ' + count + ' of ' : ''}
              {entries.length} in loaded events
            </Text>
            {entries.length > count && (
              <Button
                variant="default"
                size="xs"
                onClick={() => setCount((n) => n + pageSize)}
              >
                Show earlier entries
              </Button>
            )}
          </Group>
          {entries.slice(-count).map(({ index, label, preview }) => (
            <button
              key={index + '-' + label}
              type="button"
              onClick={() => {
                setOpen(false);
                onJump(rows[index]);
              }}
            >
              <Text
                component="span"
                size="xs"
                c={label === 'Failure' ? 'red' : 'dimmed'}
              >
                {index + 1} · {label}
              </Text>
              <Text component="span" size="sm" truncate>
                {preview}
              </Text>
            </button>
          ))}
        </Stack>
      )}
    </div>
  );
}
