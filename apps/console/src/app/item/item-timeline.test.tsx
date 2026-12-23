import type { ItemTimelineEvent } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ItemTimeline } from './item-timeline';

function show(events: ItemTimelineEvent[]) {
  render(
    <MantineProvider>
      <ItemTimeline events={events} />
    </MantineProvider>,
  );
}

const r1 = 'org/repo#42/r1';
const r2 = 'org/repo#42/r2';
const start = '2026-12-21T03:14:00.123Z';
const retry = '2026-12-21T03:14:42.123Z';

describe('item timeline', () => {
  it('shows retries and outcomes up front and expands the steps in recording order', () => {
    show([
      { at: start, runId: r1, label: 'Run requested' },
      { at: start, runId: r1, label: 'Dispatched' },
      { at: start, label: 'Source observed', detail: 'updated' },
      { at: retry, runId: r1, label: 'Run failed' },
      { at: retry, runId: r2, label: 'Automatic retry requested' },
      {
        at: '2026-12-21T03:23:11.123Z',
        runId: r2,
        label: 'Runner claimed work',
      },
      { at: '2026-12-21T03:23:12.123Z', runId: r2, label: 'Run succeeded' },
      {
        at: '2026-12-21T03:23:12.125Z',
        runId: r2,
        label: 'Last session activity',
      },
    ]);
    const first = screen.getByRole('button', { name: /Run 1.*4 events/ });
    const second = screen.getByRole('button', { name: /Run 2.*4 events/ });
    expect(first).toHaveTextContent('Failed');
    expect(first).toHaveTextContent('42s');
    expect(second).toHaveTextContent('Automatic retry requested');
    expect(second).toHaveTextContent('Succeeded');
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-expanded', 'true');
    expect(second).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/Item · updated/)).toBeVisible();
    expect(
      Array.from(document.querySelectorAll('li.timeline-step time'), (t) =>
        t.getAttribute('datetime'),
      ),
    ).toEqual([start, start, start, retry]);
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getByText('+8m 29s')).toBeVisible();
    expect(screen.getByText('03:23:12.125')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByText('Last session activity')).toBeNull();
  });

  it('shows unfinished work without inventing a result and normalizes offsets before grouping', () => {
    show([
      {
        at: '2026-12-20T23:14:00.123-04:00',
        runId: r1,
        label: 'Run requested',
      },
      { at: retry, runId: r1, label: 'Dispatched' },
      { at: retry, label: 'Source observed', detail: 'outside the run' },
    ]);
    const toggle = screen.getByRole('button', { name: /Run 1.*2 events/ });
    expect(toggle).toHaveTextContent('42s');
    expect(toggle).not.toHaveTextContent(/Failed|Succeeded/);
    expect(screen.getByText('outside the run')).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByText('03:14:00.123')).toBeVisible();
    expect(screen.getByText('Dispatched')).toBeVisible();
  });

  it('keeps interleaved runs and standalone events in order across midnight', () => {
    show([
      { at: start, runId: r1, label: 'Run requested' },
      { at: start, runId: r2, label: 'Run requested' },
      { at: retry, runId: r1, label: 'Run failed' },
      { at: '2026-12-22T00:00:00Z', runId: r1, label: 'Last session activity' },
      { at: '2026-12-22T00:00:01Z', label: 'Work item closed' },
    ]);
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual([
      'Run 1',
      'Run 2',
      'Run 1',
      'Run 1',
    ]);
    expect(screen.getByText('22 Dec 2026 · UTC')).toBeVisible();
    expect(screen.getByText('Work item closed')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
