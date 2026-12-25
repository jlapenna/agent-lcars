import type { HandoffView } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SessionHandoffs } from '../sessions/session-handoffs';
import { ItemHandoff, takeoverAnchor } from './item-handoff';

const WORK = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const handoff = (over: Partial<HandoffView> = {}): HandoffView => ({
  anchor: { kind: 'work', id: WORK },
  to: 'session',
  sessionId: 'cli-1',
  host: 'pike',
  agent: 'claude-code',
  by: 'user:operator',
  at: new Date(Date.now() - 5 * 60_000).toISOString(),
  liveness: 'live',
  title: 'Fix the importer',
  standing: true,
  ...over,
});
const show = (ui: React.ReactNode) =>
  render(<MantineProvider>{ui}</MantineProvider>);

describe('ItemHandoff', () => {
  it('renders nothing without a record or a command', () => {
    show(<ItemHandoff canViewSessions />);
    expect(screen.queryByTestId('item-handoff')).toBeNull();
  });

  it('names the session that took the item over and links it for an admin', () => {
    show(<ItemHandoff handoff={handoff()} canViewSessions />);
    expect(screen.getByTestId('item-handoff-record').textContent).toBe(
      'Taken over by Fix the importer on pike · 5 minutes ago',
    );
    expect(
      screen
        .getByRole('link', { name: 'Fix the importer' })
        .getAttribute('href'),
    ).toBe('/sessions/cli-1');
    expect(screen.queryByTestId('item-handoff-takeover')).toBeNull();
  });

  it('shows the session id when it has no title, and no link to a non-admin', () => {
    show(
      <ItemHandoff
        handoff={handoff({ to: 'fleet', title: undefined })}
        canViewSessions={false}
      />,
    );
    expect(screen.getByTestId('item-handoff-record').textContent).toBe(
      'Handed to the fleet by cli-1 on pike · 5 minutes ago',
    );
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('names only the session when its host and title were left out', () => {
    show(
      <ItemHandoff
        handoff={handoff({ host: undefined, title: undefined })}
        canViewSessions={false}
      />,
    );
    expect(screen.getByTestId('item-handoff-record').textContent).toBe(
      'Taken over by cli-1 · 5 minutes ago',
    );
  });

  it('says when a takeover no longer stands', () => {
    show(
      <ItemHandoff
        handoff={handoff({ liveness: 'ended', standing: false })}
        canViewSessions
      />,
    );
    expect(screen.getByTestId('item-handoff-record').textContent).toContain(
      'that session has ended and no longer holds this work',
    );
  });

  it('offers the takeover command beside a record', () => {
    show(
      <ItemHandoff
        handoff={handoff({ to: 'fleet' })}
        takeover="acme/widget#12"
        canViewSessions
      />,
    );
    expect(screen.getByTestId('item-handoff-takeover').textContent).toContain(
      'lcars work takeover acme/widget#12',
    );
    expect(
      screen.getByRole('button', { name: 'Copy takeover command' }),
    ).toBeTruthy();
  });
});

describe('takeoverAnchor', () => {
  it('offers the command only for an admitted item no run is working', () => {
    const github = { kind: 'github' as const, repo: 'acme/widget', issue: 12 };
    expect(takeoverAnchor(github, 'parked')).toBe('acme/widget#12');
    expect(takeoverAnchor({ kind: 'work', id: WORK }, 'failed')).toBe(WORK);
    expect(takeoverAnchor(github, 'done')).toBe('acme/widget#12');
    expect(takeoverAnchor(github, 'running')).toBeUndefined();
    expect(takeoverAnchor(github, undefined)).toBeUndefined();
  });
});

describe('SessionHandoffs', () => {
  it('renders nothing for a session with no records', () => {
    show(<SessionHandoffs handoffs={[]} />);
    expect(screen.queryByTestId('session-handoffs')).toBeNull();
  });

  it('lists each record with a link to its item', () => {
    show(
      <SessionHandoffs
        handoffs={[
          handoff(),
          handoff({
            anchor: { kind: 'github', repo: 'acme/widget', issue: 12 },
            to: 'fleet',
            branch: 'fix/importer',
          }),
        ]}
      />,
    );
    const rows = screen.getByTestId('session-handoffs').querySelectorAll('p');
    expect([...rows].map((row) => row.textContent)).toEqual([
      'Handoffs',
      `Took over ${WORK} · 5 minutes ago`,
      'Handed to the fleet: acme/widget#12 · branch fix/importer · 5 minutes ago',
    ]);
    expect(screen.getByRole('link', { name: WORK }).getAttribute('href')).toBe(
      `/work/${WORK}`,
    );
    expect(
      screen.getByRole('link', { name: 'acme/widget#12' }).getAttribute('href'),
    ).toBe('/task/acme/widget/12');
  });
});
