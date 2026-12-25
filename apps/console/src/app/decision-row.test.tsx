import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../lib/action-items';
import type { BoardCard } from './board-card';
import { DecisionRow } from './decision-row';

vi.mock('./item-overflow-menu', () => ({
  ItemOverflowMenu: ({ item }: { item: ActionItem }) => (
    <button aria-label={`More actions for #${item.number}`}>More</button>
  ),
}));

function makeItem(overrides: Partial<ActionItem> = {}): ActionItem {
  return {
    kind: 'issue',
    repo: { owner: 'agent', name: 'lcars' },
    number: 249,
    title: 'Responsive Inbox',
    url: 'https://github.com/agent/lcars/issues/249',
    updatedAt: '2026-07-30T00:00:00Z',
    actionTypes: [],
    labels: [],
    assigneeLogins: [],
    ...overrides,
  };
}

function makeCard(item: ActionItem): BoardCard {
  return { item };
}

function renderRow(
  props: {
    selected?: boolean;
    href?: string;
    loading?: boolean;
    onNavigate?: () => void;
  } = {},
) {
  render(
    <MantineProvider>
      <DecisionRow
        card={makeCard(makeItem())}
        href={props.href ?? '/inbox?item=agent%2Flcars%23249'}
        selected={props.selected ?? false}
        loading={props.loading}
        onNavigate={props.onNavigate}
      />
    </MantineProvider>,
  );
}

describe('DecisionRow', () => {
  it('shows the decision description next to the original title', () => {
    render(
      <MantineProvider>
        <DecisionRow
          card={{
            item: makeItem(),
            decisionSummary: <span>Choose the retention period.</span>,
          }}
          href="/inbox?item=agent%2Flcars%23249"
          selected={false}
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole('link', { name: /Responsive Inbox/ }),
    ).toHaveTextContent('Choose the retention period.');
  });

  it('renders the Respond affordance inside the one row link', () => {
    renderRow();
    const link = screen.getByRole('link', { name: /Responsive Inbox/ });
    const respond = link.querySelector('.decision-row__respond');
    expect(respond).toHaveTextContent('Respond');
    // Visual only: the row link is the single control, so locators stay
    // unambiguous and the accessible name stays the decision itself.
    expect(respond).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows immediate progress while item details are loading', () => {
    const onNavigate = vi.fn();
    renderRow({ href: '#item', loading: true, onNavigate });

    const link = screen.getByRole('link', { name: /Responsive Inbox/ });
    expect(link).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByLabelText('Loading item details')).toBeTruthy();

    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it('does not show current-page progress for a modified click', () => {
    const onNavigate = vi.fn();
    renderRow({ href: '#item', onNavigate });

    fireEvent.click(screen.getByRole('link', { name: /Responsive Inbox/ }), {
      metaKey: true,
    });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('draws a local session that needs its operator with Open and Snooze', () => {
    const onSnooze = vi.fn();
    render(
      <MantineProvider>
        <DecisionRow
          card={{
            session: {
              sessionId: 's1',
              liveness: 'idle',
              agent: 'claude-code',
              host: 'pike',
              title: 'Fix the importer',
              status: 'Waiting for review',
              turns: 4,
              totalTokens: 0,
              startedAt: '2026-07-30T00:00:00Z',
              lastActivityAt: '2026-07-30T00:00:00Z',
              repo: { owner: 'agent', name: 'lcars' },
            },
            host: 'pike',
            attention: 'blocked',
            since: '2026-07-30T00:00:00Z',
          }}
          href="/inbox?item=session%3As1"
          selected={false}
          onNavigate={() => undefined}
          onSnooze={onSnooze}
        />
      </MantineProvider>,
    );
    const row = screen.getByTestId('queue-row-session-s1');
    expect(row).toHaveAttribute('data-reason', 'session-blocked');
    expect(row).toHaveTextContent('Session blocked');
    expect(row).toHaveTextContent('Fix the importer');
    expect(row).toHaveTextContent('Waiting for review');
    expect(row).toHaveTextContent('claude');
    expect(row).toHaveTextContent('pike');
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      '/inbox?item=session%3As1',
    );
    expect(row).toHaveTextContent('Open');
    fireEvent.click(
      screen.getByRole('button', { name: 'Snooze Fix the importer' }),
    );
    expect(onSnooze).toHaveBeenCalledOnce();
  });

  it('shows what a blocked session asks instead of its status line', () => {
    const since = '2026-07-30T00:00:00Z';
    render(
      <MantineProvider>
        <DecisionRow
          card={{
            session: {
              sessionId: 's1',
              liveness: 'idle',
              agent: 'claude-code',
              status: 'Waiting for review',
              turns: 4,
              totalTokens: 0,
              startedAt: since,
              lastActivityAt: since,
              blocked: { reason: 'question', since, ask: 'Which database?' },
            },
            host: 'pike',
            attention: 'blocked',
            since,
          }}
          href="/inbox?item=session%3As1"
          selected={false}
          onNavigate={() => undefined}
        />
      </MantineProvider>,
    );
    const row = screen.getByTestId('queue-row-session-s1');
    expect(row).toHaveTextContent('Which database?');
    expect(row).not.toHaveTextContent('Waiting for review');
  });
});
