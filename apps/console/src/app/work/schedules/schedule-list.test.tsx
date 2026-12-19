import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ScheduleList, type ScheduleView } from './schedule-list';

// ScheduleActions ('use client') needs an app router context - mocked the
// same way work-actions.test.tsx does, since no <AppRouterContext.Provider>
// is mounted in this render.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

function schedule(over: Partial<ScheduleView> = {}): ScheduleView {
  return {
    id: '01M107KR3X6VDH7NZ4JDXZNSS2',
    cron: '0 * * * *',
    spec: {
      title: 'Hourly sync',
      description: 'd',
      pipeline: 'claude',
      target: { repo: 'jlapenna/agent-lcars' },
    },
    enabled: true,
    revision: 1,
    ...over,
  };
}

function renderList(schedules: ScheduleView[]) {
  render(
    <MantineProvider>
      <ScheduleList
        schedules={schedules}
        enable={vi.fn()}
        disable={vi.fn()}
        update={vi.fn()}
        remove={vi.fn()}
      />
    </MantineProvider>,
  );
}

// Below `sm`, ScheduleList renders grouped mobile cards instead of the
// 8-column table (same split as WorkList / SessionTable). Both branches mount
// in the DOM, and jsdom 31+ hides the `hiddenFrom="sm"` cards at the default
// desktop viewport, so card-branch role queries pass `{ hidden: true }`.
describe('ScheduleList', () => {
  it('shows an empty state with no schedules', () => {
    renderList([]);
    expect(screen.getByText('No schedules yet.')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-cards')).toBeNull();
  });

  it('renders title, cron, pipeline, repo, enabled state, and a last-item link in both views', () => {
    renderList([schedule({ lastItemId: '01M107KR3X6VDH7NZ4JDXZNSS3' })]);
    const table = screen.getByRole('table');
    expect(within(table).getByText('Hourly sync')).toBeInTheDocument();
    expect(within(table).getByText('0 * * * *')).toBeInTheDocument();
    expect(
      within(table).getByRole('link', { name: '01M107KR3X6VDH7NZ4JDXZNSS3' }),
    ).toHaveAttribute('href', '/work/01M107KR3X6VDH7NZ4JDXZNSS3');
    expect(
      within(table).getByRole('button', { name: 'Disable' }),
    ).toBeInTheDocument();

    const cards = screen.getByTestId('schedule-cards');
    expect(within(cards).getByText('jlapenna/agent-lcars')).toBeInTheDocument();
    expect(within(cards).getByText('Hourly sync')).toBeInTheDocument();
    expect(within(cards).getByText('0 * * * *')).toBeInTheDocument();
    expect(within(cards).getByText('claude')).toBeInTheDocument();
    expect(within(cards).getByText('Enabled')).toBeInTheDocument();
    expect(
      within(cards).getByRole('link', {
        name: '01M107KR3X6VDH7NZ4JDXZNSS3',
        hidden: true,
      }),
    ).toHaveAttribute('href', '/work/01M107KR3X6VDH7NZ4JDXZNSS3');
    expect(
      within(cards).getByRole('button', { name: 'Disable', hidden: true }),
    ).toBeInTheDocument();
  });

  it('groups interleaved schedules and keeps unreadable targets actionable last', () => {
    const spec = schedule().spec!;
    renderList([
      schedule({ id: 'invalid', spec: undefined }),
      schedule({ id: 'first' }),
      schedule({
        id: 'other',
        spec: { ...spec, target: { repo: 'abc/repo' } },
      }),
      schedule({ id: 'second', spec: { ...spec, title: 'Second sync' } }),
    ]);
    const table = screen.getByRole('table');
    const [, other, grouped, unavailable] =
      within(table).getAllByRole('rowgroup');
    expect(other).toHaveAccessibleName('abc/repo');
    expect(grouped).toHaveAccessibleName('jlapenna/agent-lcars');
    expect(within(grouped).getByText('jlapenna/agent-lcars')).toHaveAttribute(
      'rowspan',
      '2',
    );
    const rows = within(grouped).getAllByRole('row');
    expect(rows[0]).toHaveTextContent('Hourly sync');
    expect(rows[1]).toHaveTextContent('Second sync');
    expect(unavailable).toHaveAccessibleName('Repository unavailable');
    expect(
      within(unavailable).getByRole('button', { name: 'Edit' }),
    ).toBeVisible();

    const cards = screen.getByTestId('schedule-cards');
    const mobileGroups = within(cards).getAllByRole('region', { hidden: true });
    expect(
      mobileGroups.map((group) => group.getAttribute('aria-label')),
    ).toEqual(['abc/repo', 'jlapenna/agent-lcars', 'Repository unavailable']);
    expect(
      within(mobileGroups[1]).getByText('Hourly sync'),
    ).toBeInTheDocument();
    expect(
      within(mobileGroups[1]).getByText('Second sync'),
    ).toBeInTheDocument();
    expect(
      within(mobileGroups[2]).getByRole('button', {
        name: 'Edit',
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it('offers Enable for a disabled schedule', () => {
    renderList([schedule({ enabled: false })]);
    expect(
      within(screen.getByRole('table')).getByRole('button', { name: 'Enable' }),
    ).toBeInTheDocument();
    const cards = screen.getByTestId('schedule-cards');
    expect(within(cards).getByText('Disabled')).toBeInTheDocument();
    expect(
      within(cards).getByRole('button', { name: 'Enable', hidden: true }),
    ).toBeInTheDocument();
  });
  it('shows disabled reasons and labeled UTC/local next occurrence without changing cron', async () => {
    renderList([
      schedule({
        disabledReason: 'grant-revoked',
        nextDueAt: '2026-08-27T10:23:00.000Z',
        lastClosedSlotAt: '2026-08-27T10:22:00.000Z',
      }),
    ]);
    const table = screen.getByRole('table');
    expect(
      within(table).getByText(
        'Creator grant revoked or repository unavailable',
      ),
    ).toBeVisible();
    expect(
      within(table).getByText('UTC: 2026-08-27T10:23:00.000Z'),
    ).toBeVisible();
    expect(await within(table).findByText(/^Local \(/)).toBeVisible();
    expect(within(table).getByText('0 * * * *')).toBeVisible();
    expect(
      within(table).getByText(/Work admitted earlier may still finish/),
    ).toBeVisible();

    const cards = screen.getByTestId('schedule-cards');
    expect(
      within(cards).getByText(
        'Creator grant revoked or repository unavailable',
      ),
    ).toBeInTheDocument();
    expect(
      within(cards).getByText('UTC: 2026-08-27T10:23:00.000Z'),
    ).toBeInTheDocument();
    expect(await within(cards).findByText(/^Local \(/)).toBeInTheDocument();
  });
  it.each([
    ['invalid', 'Invalid schedule; edit to repair'],
    ['operator', 'Disabled by an operator'],
  ] as const)(
    'explains %s and offers repair/deletion',
    (disabledReason, message) => {
      renderList([
        schedule({ enabled: false, disabledReason, spec: undefined }),
      ]);
      const table = screen.getByRole('table');
      expect(within(table).getByText(message)).toBeVisible();
      expect(within(table).getByText('No next occurrence')).toBeVisible();
      expect(within(table).getByRole('button', { name: 'Edit' })).toBeVisible();
      expect(
        within(table).getByRole('button', { name: 'Delete' }),
      ).toBeVisible();

      const cards = screen.getByTestId('schedule-cards');
      expect(within(cards).getByText(message)).toBeInTheDocument();
      expect(within(cards).getByText('No next occurrence')).toBeInTheDocument();
      expect(
        within(cards).getByRole('button', { name: 'Edit', hidden: true }),
      ).toBeInTheDocument();
      expect(
        within(cards).getByRole('button', { name: 'Delete', hidden: true }),
      ).toBeInTheDocument();
    },
  );
});
