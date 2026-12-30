import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ActionItem } from '../lib/action-items';
import { BridgeDetail } from './bridge-detail';
import type { BridgeDetail as Descriptor } from './bridge-rows';

// The real workspace card pulls the 'use server' actions module (auth,
// firestore, GitHub client), which jsdom can't load; this suite is about the
// pane, not the card's internals. The run and session rows have their own
// suites.
vi.mock('./action-item-card', () => ({
  ActionItemCard: ({ item }: { item: { number: number } }) => (
    <div data-testid="full-card">#{item.number}</div>
  ),
}));
vi.mock('./run-rows', () => ({
  DispatchRow: () => <div data-testid="live-run-detail" />,
  FinishedRunRow: () => <div data-testid="recent-run-detail" />,
}));
vi.mock('./session-row', () => ({
  SessionRow: () => <div data-testid="session-detail" />,
}));
// WorkActions ('use client') calls useRouter() unconditionally - same
// app-router-context workaround as work-actions.test.tsx.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

function parkedItem(anchor: Record<string, unknown>) {
  return {
    id:
      'work' in anchor
        ? 'work:01M107KR3X6VDH7NZ4JDXZNSS2'
        : 'octo/example#1502',
    anchor,
    state: 'parked',
    spec: {
      title: 'Stopped thing',
      description: 'd',
      pipeline: 'claude',
      target: { repo: 'jlapenna/agent-lcars' },
    },
    origin: { principal: 'user:jlapenna', channel: 'console' },
    createdAt: '2026-08-27T04:00:00.000Z',
    updatedAt: '2026-08-27T04:30:00.000Z',
    runs: [
      {
        runId: 'work:01M107KR3X6VDH7NZ4JDXZNSS2/r1',
        createdAt: '2026-08-27T04:00:00.000Z',
        state: 'finished',
      },
    ],
  } as never;
}

function renderItem(number: number): Descriptor {
  return {
    kind: 'item',
    card: {
      item: {
        number,
        kind: 'issue',
        title: 'Deploy wait',
        repo: { owner: 'o', name: 'r' },
        url: `https://github.com/o/r/issues/${number}`,
      } as ActionItem,
    },
  };
}

describe('BridgeDetail', () => {
  it('shows a guidance empty state when no row is selected', () => {
    render(
      <MantineProvider>
        <BridgeDetail detail={{ kind: 'none' }} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('bridge-detail-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('bridge-detail')).toBeNull();
  });

  it('renders the workspace card for a deploy-wait item', () => {
    render(
      <MantineProvider>
        <BridgeDetail detail={renderItem(30)} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('full-card')).toBeInTheDocument();
    expect(screen.getByTestId('bridge-detail')).toBeInTheDocument();
    expect(screen.getByText('Post-deploy action')).toBeInTheDocument();
  });

  it('offers a back control that clears the selection for every kind', () => {
    render(
      <MantineProvider>
        <BridgeDetail detail={renderItem(30)} repoFilterKey="o/r" />
      </MantineProvider>,
    );
    expect(screen.getByText('← All activity')).toHaveAttribute(
      'href',
      '/?repo=o%2Fr',
    );
  });

  it('clears a selection on its owning page with the repository scope', () => {
    render(
      <MantineProvider>
        <BridgeDetail
          detail={renderItem(30)}
          repoFilterKey="o/r"
          backHref="/work?repo=o%2Fr"
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole('link', { name: '← All activity' }),
    ).toHaveAttribute('href', '/work?repo=o%2Fr');
  });

  it('clears a selected row while keeping the repo scope and view (#2236)', () => {
    render(
      <MantineProvider>
        <BridgeDetail
          detail={renderItem(30)}
          repoFilterKey="o/r"
          view={{ agent: 'codex' }}
        />
      </MantineProvider>,
    );
    const href = screen
      .getByRole('link', { name: '← All activity' })
      .getAttribute('href');
    const query = new URL(href!, 'http://localhost').searchParams;
    expect(query.get('repo')).toBe('o/r');
    expect(query.get('agent')).toBe('codex');
    expect(query.has('sel')).toBe(false);
  });

  it('renders the run detail variant for a live run', () => {
    const detail: Descriptor = { kind: 'liveRun', run: { id: 'r1' } };
    render(
      <MantineProvider>
        <BridgeDetail detail={detail} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('live-run-detail')).toBeInTheDocument();
  });

  it('previews native stopped work with its cancel and retry controls', async () => {
    const cancel = vi.fn(async () => [null, undefined] as const);
    const redispatch = vi.fn(async () => [null, undefined] as const);
    render(
      <MantineProvider>
        <BridgeDetail
          detail={{
            kind: 'parkedWork',
            item: parkedItem({ workId: '01M107KR3X6VDH7NZ4JDXZNSS2' }),
          }}
          cancel={cancel}
          redispatch={redispatch}
        />
      </MantineProvider>,
    );
    expect(screen.getByText('Stopped work')).toBeInTheDocument();
    expect(screen.getByTestId('item-summary-state')).toHaveTextContent(
      'parked',
    );
    expect(screen.getByRole('link', { name: 'Stopped thing' })).toHaveAttribute(
      'href',
      '/work/01M107KR3X6VDH7NZ4JDXZNSS2',
    );
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Cancel work?' }),
    );
    expect(dialog.getByText('Stopped thing')).toBeVisible();
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel work' }));
    expect(cancel).toHaveBeenCalledExactlyOnceWith({
      id: '01M107KR3X6VDH7NZ4JDXZNSS2',
      runId: 'work:01M107KR3X6VDH7NZ4JDXZNSS2/r1',
      state: 'parked',
    });
  });

  it("lists each stopped item's runs with their outcome under the summary", () => {
    render(
      <MantineProvider>
        <BridgeDetail
          detail={{
            kind: 'parkedWork',
            item: {
              ...parkedItem({ workId: '01M107KR3X6VDH7NZ4JDXZNSS2' }),
              runs: [
                {
                  runId: 'run-a',
                  createdAt: '2026-08-27T04:00:00.000Z',
                  state: 'finished',
                  result: { ok: false, summary: 'park' },
                },
                {
                  runId: 'run-b',
                  createdAt: '2026-08-27T04:20:00.000Z',
                  state: 'running',
                },
              ],
            } as never,
          }}
          backHref="/work"
          backLabel="Stopped work"
        />
      </MantineProvider>,
    );
    const runs = screen.getByTestId('stopped-work-runs');
    expect(runs).toHaveTextContent('Runs (2)');
    expect(runs).toHaveTextContent('run-a · finished · not ok · park');
    expect(runs).toHaveTextContent('run-b · running');
    // The back control names the list it returns to.
    expect(
      screen.getByRole('link', { name: '← Stopped work' }),
    ).toHaveAttribute('href', '/work');
  });

  it('points GitHub-anchored stopped work at its GitHub redispatch step', () => {
    render(
      <MantineProvider>
        <BridgeDetail
          detail={{
            kind: 'parkedWork',
            item: parkedItem({ repo: 'octo/example', issue: 1502 }),
          }}
        />
      </MantineProvider>,
    );
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(
      screen.getByRole('link', { name: /redispatch on github/i }),
    ).toHaveAttribute('href', 'https://github.com/octo/example/issues/1502');
    expect(screen.getByRole('link', { name: 'Stopped thing' })).toHaveAttribute(
      'href',
      '/task/octo/example/1502',
    );
  });
});
