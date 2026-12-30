import type { TranscriptTimelineEvent as Event } from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { SessionTimeline } from './session-timeline';

vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div>{children}</div>,
}));

const user = (text: string): Event => ({ kind: 'text', role: 'user', text });
const reply = (text: string): Event => ({
  kind: 'text',
  role: 'assistant',
  text,
});

function show(events: Event[]) {
  render(
    <MantineProvider>
      <SessionTimeline
        events={[{ kind: 'elision', events, elidedCount: events.length }]}
      />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Session outline' }));
}

it('uses readable text for prompts and replies and preserves literal tool errors', () => {
  show([
    user('/review `config.ts`'),
    reply('See [results](https://example.org/report)'),
    user('Why?'),
    { kind: 'tool_result', isError: true, content: '**denied**' },
  ]);
  expect(
    screen.getByRole('button', { name: /Prompt\s*\/review config\.ts/ }),
  ).toBeVisible();
  expect(
    screen.getByRole('button', { name: /Reply\s*See results/ }),
  ).not.toHaveTextContent('https:');
  expect(screen.getByRole('button', { name: /Failure/ })).toHaveTextContent(
    '**denied**',
  );
});

it('jumps by position through duplicate turns and nested failures in collapsed history', () => {
  show([
    user('Repeat'),
    reply('Interim'),
    reply('Done'),
    user('Repeat'),
    {
      kind: 'sidechain-group',
      events: [
        user('nested'),
        { kind: 'tool_result', isError: true, content: 'denied' },
      ],
    },
    reply('Done'),
  ]);
  expect(screen.getAllByRole('button', { name: /· Reply/ })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: /Interim/ })).toBeNull();
  expect(screen.getByRole('button', { name: /5 · Subagent/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /4 · Prompt/ }));
  expect(screen.getByText('Outline · Event 4 of 7')).toBeVisible();
  expect(document.activeElement).toHaveTextContent('Repeat');
  fireEvent.click(screen.getByText('Show full timeline'));
  fireEvent.click(screen.getByRole('button', { name: 'Session outline' }));
  fireEvent.change(screen.getByLabelText('Outline entries'), {
    target: { value: 'Failure' },
  });
  expect(screen.queryByRole('button', { name: /· Prompt/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /6 · Failure/ }));
  expect(document.activeElement).toHaveTextContent('denied');
  expect(document.activeElement?.querySelector('details')).toHaveAttribute(
    'open',
  );
});

it('pages outline entries, expanded history and search results independently', async () => {
  show(Array.from({ length: 101 }, (_, i) => user('Question ' + i)));
  expect(screen.queryByRole('button', { name: /^1 · Prompt/ })).toBeNull();
  fireEvent.click(screen.getByText('Show earlier entries'));
  expect(screen.getByRole('button', { name: /^62 · Prompt/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Session outline' }));
  fireEvent.click(screen.getByText('Show 101 more events'));
  await waitFor(() =>
    expect(screen.getByText('Show next 1 event')).toBeVisible(),
  );
  expect(screen.queryByText('Question 100')).toBeNull();
  fireEvent.click(screen.getByText('Show next 1 event'));
  expect(screen.getByText('Question 100')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Search loaded events'), {
    target: { value: 'Question' },
  });
  expect(screen.getByText('101 matching events')).toBeVisible();
  expect(screen.queryByText('Question 12')).toBeNull();
  fireEvent.click(screen.getByText('Show more matches'));
  expect(screen.getByText('Question 12')).toBeVisible();
});

it('leaves commentary before pending tools out of replies and keeps terminal boundaries', () => {
  show([
    user('Prompt'),
    reply('Checking'),
    { kind: 'tool_use', name: 'Bash', inputJson: '{}' },
    user('Retry'),
    reply('First answer'),
    { kind: 'result', subtype: 'error', isError: true },
    reply('Second answer'),
  ]);
  expect(screen.getAllByRole('button', { name: /· Reply/ })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: /Checking/ })).toBeNull();
});

it('keeps context across live appends and releases a shifted selection', () => {
  const view = (windowStart: string, more: Event[] = []) => (
    <MantineProvider>
      <SessionTimeline
        live
        windowStart={windowStart}
        events={[
          {
            kind: 'elision',
            elidedCount: 4 + more.length,
            events: [
              user('One'),
              user('Two'),
              user('Three'),
              user('Four'),
              ...more,
            ],
          },
        ]}
      />
    </MantineProvider>
  );
  const { rerender } = render(view('1'));
  fireEvent.click(screen.getByRole('button', { name: 'Session outline' }));
  fireEvent.click(screen.getByRole('button', { name: /4 · Prompt/ }));
  fireEvent.click(screen.getByText('Show more context'));
  expect(screen.getByText('One')).toBeVisible();
  const search = screen.getByLabelText('Search loaded events');
  search.focus();
  rerender(view('1', [reply('New reply')]));
  expect(screen.getByText('One')).toBeVisible();
  expect(screen.getByText('Outline · Event 4 of 5')).toBeVisible();
  expect(search).toHaveFocus();
  rerender(view('2'));
  expect(screen.queryByText(/Outline · Event/)).toBeNull();
});
