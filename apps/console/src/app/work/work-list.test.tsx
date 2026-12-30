import type { ItemView } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { admittedAt, admittedQueue, WorkList } from './work-list';

const item: ItemView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'parked',
  spec: {
    title: 'Add healthz',
    description: 'd',
    pipeline: 'claude',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'user:jlapenna', channel: 'api' },
  createdAt: '2026-08-26T10:00:00.000Z',
  updatedAt: '2026-08-26T10:05:00.000Z',
  runs: [],
  sessions: [],
};

function renderList(items: ItemView[]) {
  render(
    <MantineProvider>
      <WorkList items={items} />
    </MantineProvider>,
  );
}

// Below `sm`, WorkList renders a card list instead of the 6-column table
// (#1814). Both branches mount in the DOM, and jsdom 31+ evaluates Mantine's
// visibleFrom/hiddenFrom media queries at the default desktop viewport (hiding
// the `hiddenFrom="sm"` card list with `display: none` - see
// session-table.test.tsx), so role queries pass `{ hidden: true }` when
// asserting across both views.
describe('WorkList', () => {
  it('shows deploy status alongside Work state in both the table and phone card', () => {
    render(
      <MantineProvider>
        <WorkList
          items={[
            { ...item, state: 'done', deploySummary: 'Deploy workflow failed' },
          ]}
        />
      </MantineProvider>,
    );
    for (const form of ['row', 'card']) {
      const row = within(screen.getByTestId('work-' + form + '-' + item.id));
      expect(row.getByText('done')).toBeInTheDocument();
      expect(row.getByText('Deploy workflow failed')).toBeInTheDocument();
    }
  });
  it('shows the actual fallback pipeline while retaining the requested provider', () => {
    renderList([
      {
        ...item,
        state: 'running',
        runs: [
          {
            runId: 'work:x/r2',
            state: 'running',
            pipeline: 'codex',
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            providerFallback: {
              allowedPipelines: ['codex'],
              attemptedPipelines: ['claude', 'codex'],
              originalRunId: 'work:x/r1',
              fromRunId: 'work:x/r1',
              trigger: {
                reason: 'provider-limit',
                failureRunId: 'work:x/r1',
                limitedPipeline: 'claude',
              },
            },
          },
        ],
      },
    ]);
    expect(
      screen.getAllByText(/codex \(fallback; requested claude\)/),
    ).toHaveLength(2);
  });
  it('splits admitted work from recent work, stopped items first', () => {
    renderList([
      { ...item, id: '01J5Z3K9QX8F0N2B4V6C8D1E3H', state: 'running' },
      { ...item, id: '01J5Z3K9QX8F0N2B4V6C8D1E3J', state: 'done' },
      item,
    ]);
    expect(
      within(screen.getByTestId('work-cards'))
        .getAllByRole('heading', { hidden: true })
        .map((node) => node.textContent),
    ).toEqual(['Review next', 'In progress', 'Finished']);
    const queue = screen.getByTestId('work-admitted-queue');
    expect(within(queue).getByText('In progress')).toBeInTheDocument();
    expect(
      within(queue).getAllByRole('link', { name: /Add healthz/ }),
    ).toHaveLength(1);
    const recent = within(screen.getByTestId('work-review')).getAllByRole(
      'link',
      { name: /Add healthz/ },
    );
    expect(recent[0]).toHaveAttribute('href', `/work/${item.id}`);
    expect(screen.getAllByText('parked')[0]).toBeInTheDocument();
  });

  it('omits empty panels and provider limits on phones', () => {
    renderList([
      { ...item, id: '01J5Z3K9QX8F0N2B4V6C8D1E3H', state: 'running' },
    ]);
    const cards = screen.getByTestId('work-cards');
    expect(
      within(cards).queryByText(/Finished|Review next|ceiling/),
    ).toBeNull();
  });

  it('orders the admitted queue by priority, FIFO within a priority', () => {
    const at = (minute: number) =>
      `2026-08-26T10:${String(minute).padStart(2, '0')}:00.000Z`;
    const running = (
      id: string,
      title: string,
      priority: 'urgent' | 'normal' | 'background',
      minute: number,
    ): ItemView => ({
      ...item,
      id,
      state: 'running',
      createdAt: at(minute),
      spec: { ...item.spec, title, priority },
    });
    const queue = admittedQueue([
      running('a', 'late normal', 'normal', 30),
      running('b', 'background', 'background', 1),
      running('c', 'early normal', 'normal', 10),
      running('d', 'urgent', 'urgent', 40),
    ]);
    expect(queue.map((entry) => entry.spec.title)).toEqual([
      'urgent',
      'early normal',
      'late normal',
      'background',
    ]);
    renderList(queue);
    expect(
      within(screen.getByTestId('work-admitted-queue'))
        .getAllByText(/^P[123]$/)
        .map((cell) => cell.textContent),
    ).toEqual(['P1', 'P2', 'P2', 'P3']);
  });

  it('queues re-admitted work by its current run, not its first creation', () => {
    const readmitted: ItemView = {
      ...item,
      id: 'old',
      state: 'running',
      createdAt: '2026-08-26T09:00:00.000Z',
      spec: { ...item.spec, title: 'old item, new run' },
      runs: [
        {
          runId: 'work:old/r2',
          state: 'running',
          pipeline: 'claude',
          createdAt: '2026-08-26T11:00:00.000Z',
          updatedAt: '2026-08-26T11:00:00.000Z',
        },
      ],
    };
    const waiting: ItemView = {
      ...item,
      id: 'new',
      state: 'running',
      createdAt: '2026-08-26T10:00:00.000Z',
      spec: { ...item.spec, title: 'queued earlier' },
    };
    expect(
      admittedQueue([readmitted, waiting]).map((entry) => entry.id),
    ).toEqual(['new', 'old']);
    expect(admittedAt(readmitted)).toBe('2026-08-26T11:00:00.000Z');
  });

  it('links a title to its item detail page in both the card and table views', () => {
    renderList([item]);
    const links = screen.getAllByRole('link', {
      name: 'Add healthz',
      hidden: true,
    });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute('href', `/work/${item.id}`);
    }
  });

  it('shows a plain report title and report status in the table and phone card', () => {
    renderList([
      {
        ...item,
        state: 'done',
        runs: [
          {
            runId: 'work:x/r1',
            state: 'finished',
            pipeline: 'claude',
            createdAt: '2026-08-26T10:00:00.000Z',
            updatedAt: '2026-08-26T10:05:00.000Z',
            result: { ok: true, summary: 'report', message: '# Findings' },
          },
        ],
      },
      { ...item, id: '01J5Z3K9QX8F0N2B4V6C8D1E3H', state: 'done' },
    ]);
    for (const form of ['row', 'card']) {
      const report = within(screen.getByTestId('work-' + form + '-' + item.id));
      expect(report.getByText('Findings')).toBeInTheDocument();
      expect(report.getByText('done · report')).toBeInTheDocument();
    }
    expect(screen.getAllByText('done').length).toBeGreaterThan(0);
  });

  it('shows an empty state', () => {
    renderList([]);
    expect(screen.getByText(/No work items yet/)).toBeInTheDocument();
    expect(screen.queryByTestId('work-cards')).toBeNull();
  });
});
