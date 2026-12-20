import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import type { AuthoritativeTaskState } from '../../lib/authoritative-task-state';
import type { CliSession } from '../../lib/cli-sessions';
import { ClaimedIdleSection } from './claimed-idle-section';

function makeItem(overrides: Partial<ActionItem> = {}): ActionItem {
  return {
    kind: 'issue',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    number: 1,
    title: 'Stale claim',
    url: 'https://github.com/supersprinklesracing/sprinkles/issues/1',
    updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    actionTypes: [],
    labels: [],
    assigneeLogins: ['agent-lcars-bot'],
    ...overrides,
  };
}

function makeSession(overrides: Partial<CliSession> = {}): CliSession {
  return {
    sessionId: 'session-1',
    liveness: 'ended',
    agent: 'claude-code',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    turns: 1,
    totalTokens: 100,
    startedAt: '2026-07-18T00:00:00Z',
    lastActivityAt: '2026-07-18T00:00:00Z',
    ...overrides,
  };
}

function makeAuthoritativeState(
  overrides: Partial<AuthoritativeTaskState> = {},
): AuthoritativeTaskState {
  return {
    schema: 'agent-lcars.authoritative-task-state/v2',
    task: { repo: 'supersprinklesracing/sprinkles', issue: 5 },
    storageRevision: 1,
    updatedAt: '2026-07-18T00:00:00Z',
    spec: {
      title: 'Stale claim',
      description: 'A stalled task.',
      pipeline: 'claude',
      target: { repo: 'supersprinklesracing/sprinkles' },
    },
    item: {
      id: 'supersprinklesracing/sprinkles#5',
      state: 'running',
      spec: {
        title: 'Stale claim',
        description: 'A stalled task.',
        pipeline: 'claude',
        target: { repo: 'supersprinklesracing/sprinkles' },
      },
      origin: { principal: 'github:jlapenna', channel: 'github' },
      createdAt: '2026-07-18T00:00:00Z',
      updatedAt: '2026-07-18T00:00:00Z',
      runs: [],
      sessions: [],
    },
    runs: [],
    ...overrides,
  };
}

function renderSection(
  items: ActionItem[],
  cliSessions: CliSession[] = [],
  authoritativeStates?: Map<string, AuthoritativeTaskState>,
  unavailableTaskKeys?: ReadonlySet<string>,
) {
  render(
    <MantineProvider>
      <ClaimedIdleSection
        items={items}
        cliSessions={cliSessions}
        authoritativeStates={authoritativeStates}
        unavailableTaskKeys={unavailableTaskKeys}
      />
    </MantineProvider>,
  );
}

describe('ClaimedIdleSection', () => {
  it('omits itself when there are no stale claims', () => {
    renderSection([]);
    expect(screen.queryByTestId('claimed-idle-section')).toBeNull();
  });

  it('renders one row per stale claim with its updated-at age', () => {
    renderSection([makeItem({ number: 5, title: 'Fix the thing' })]);
    expect(
      screen.getByRole('heading', { name: 'Claimed but idle' }),
    ).toBeTruthy();
    expect(screen.getByTestId('claimed-idle-section')).toHaveTextContent(
      'Claimed but idle1',
    );
    expect(screen.getByTestId('compact-item-5')).toHaveTextContent(
      '#5 Fix the thing',
    );
    expect(screen.getByTestId('compact-item-5')).toHaveTextContent(
      /updated .+ ago/,
    );
    expect(
      screen.getByRole('button', { name: 'More actions for #5' }),
    ).toBeTruthy();
  });

  it('links to the most recent session that worked this item, even if ended/stale', () => {
    renderSection(
      [makeItem({ number: 5 })],
      [makeSession({ liveness: 'stale', pr: { number: 5, url: 'u' } })],
    );
    const link = screen.getByTestId('claimed-idle-session-link');
    expect(link).toHaveAttribute('href', '/sessions/session-1');
  });

  it('renders no session link when no session references the item', () => {
    renderSection(
      [makeItem({ number: 5 })],
      [makeSession({ pr: { number: 999, url: 'u' } })],
    );
    expect(screen.queryByTestId('claimed-idle-session-link')).toBeNull();
  });

  it('flags a stale-looking claim as actually locked when the orchestrator still shows a live run (#1015)', () => {
    const authoritativeStates = new Map([
      [
        'supersprinklesracing/sprinkles#5',
        makeAuthoritativeState({
          activeRunId: 'supersprinklesracing/sprinkles#5/r1',
          runs: [
            {
              runId: 'supersprinklesracing/sprinkles#5/r1',
              task: { repo: 'supersprinklesracing/sprinkles', issue: 5 },
              state: 'running',
              pipeline: 'claude',
              requestId: 'req-1',
              leaseExpiresAt: '2026-07-18T01:00:00Z',
              events: [],
              createdAt: '2026-07-18T00:00:00Z',
              updatedAt: '2026-07-18T00:00:00Z',
            },
          ],
        }),
      ],
    ]);
    renderSection([makeItem({ number: 5 })], [], authoritativeStates);

    const badge = screen.getByTestId('claimed-idle-active-run');
    expect(badge.textContent).toBe('locked · running');
  });

  it('renders no lock badge when the orchestrator has no active run for the item', () => {
    const authoritativeStates = new Map([
      ['supersprinklesracing/sprinkles#5', makeAuthoritativeState()],
    ]);
    renderSection([makeItem({ number: 5 })], [], authoritativeStates);
    expect(screen.queryByTestId('claimed-idle-active-run')).toBeNull();
  });

  it('renders no lock badge when no authoritative state was fetched at all', () => {
    renderSection([makeItem({ number: 5 })]);
    expect(screen.queryByTestId('claimed-idle-active-run')).toBeNull();
  });

  it('says why a claim is idle from the authoritative run history', () => {
    const item = makeItem({ number: 5 });
    renderSection(
      [item],
      [],
      new Map([
        [
          'supersprinklesracing/sprinkles#5',
          makeAuthoritativeState({
            runs: [
              {
                runId: 'r1',
                state: 'finished',
                createdAt: '2026-07-18T00:00:00Z',
                updatedAt: '2026-07-18T01:00:00Z',
                result: { ok: true },
              } as unknown as AuthoritativeTaskState['runs'][number],
            ],
          }),
        ],
      ]),
    );

    expect(screen.getByTestId('claimed-idle-reason').textContent).toBe(
      'Finished, not closed',
    );
    // The obvious next step for a finished claim is closing the anchor, so
    // it is a visible control here rather than only an overflow-menu item.
    expect(screen.getByRole('button', { name: 'Close issue' })).toBeTruthy();
  });

  it('does not promote Close issue on a claim that was never dispatched', () => {
    renderSection([makeItem({ number: 5 })], [], new Map());

    expect(screen.queryByRole('button', { name: 'Close issue' })).toBeNull();
  });

  it('says a claim was never dispatched when the orchestrator has no runs', () => {
    renderSection(
      [makeItem({ number: 5 })],
      [],
      new Map([['supersprinklesracing/sprinkles#5', makeAuthoritativeState()]]),
    );

    expect(screen.getByTestId('claimed-idle-reason').textContent).toBe(
      'Never dispatched',
    );
  });

  it('says a claim was never dispatched when the orchestrator has no task for it', () => {
    renderSection([makeItem({ number: 5 })], [], new Map());

    expect(screen.getByTestId('claimed-idle-reason').textContent).toBe(
      'Never dispatched',
    );
  });

  it('renders no reason when the authoritative read for the task failed', () => {
    renderSection(
      [makeItem({ number: 5 })],
      [],
      new Map(),
      new Set(['supersprinklesracing/sprinkles#5']),
    );

    expect(screen.queryByTestId('claimed-idle-reason')).toBeNull();
  });

  it('renders no reason when no authoritative state was fetched at all', () => {
    renderSection([makeItem({ number: 5 })]);

    expect(screen.queryByTestId('claimed-idle-reason')).toBeNull();
  });

  it('renders an observing mark, busy with the full instant as its title, while the window is open', () => {
    renderSection([
      makeItem({ number: 5, observeUntil: '2099-01-01T00:00:00Z' }),
    ]);

    const badge = screen.getByTestId('claimed-idle-reason');
    expect(badge.textContent).toBe('Observing until Jan 1');
    expect(badge).toHaveAttribute('title', '2099-01-01T00:00:00Z');
    expect(badge).toHaveClass('ops-state');
    expect(badge).toHaveAttribute('data-tone', 'busy');
  });

  it('an open observation window wins over "never dispatched" even with a resolved absent task', () => {
    renderSection(
      [makeItem({ number: 5, observeUntil: '2099-01-01T00:00:00Z' })],
      [],
      new Map(),
    );

    expect(screen.getByTestId('claimed-idle-reason').textContent).toBe(
      'Observing until Jan 1',
    );
  });

  it('falls through to the run-history reason once the observation window has passed', () => {
    renderSection(
      [makeItem({ number: 5, observeUntil: '2000-01-01T00:00:00Z' })],
      [],
      new Map(),
    );

    expect(screen.getByTestId('claimed-idle-reason').textContent).toBe(
      'Never dispatched',
    );
  });

  it('still defers to the lock badge over an open observation window', () => {
    const authoritativeStates = new Map([
      [
        'supersprinklesracing/sprinkles#5',
        makeAuthoritativeState({
          activeRunId: 'supersprinklesracing/sprinkles#5/r1',
          runs: [
            {
              runId: 'supersprinklesracing/sprinkles#5/r1',
              task: { repo: 'supersprinklesracing/sprinkles', issue: 5 },
              state: 'running',
              pipeline: 'claude',
              requestId: 'req-1',
              leaseExpiresAt: '2026-07-18T01:00:00Z',
              events: [],
              createdAt: '2026-07-18T00:00:00Z',
              updatedAt: '2026-07-18T00:00:00Z',
            },
          ],
        }),
      ],
    ]);
    renderSection(
      [makeItem({ number: 5, observeUntil: '2099-01-01T00:00:00Z' })],
      [],
      authoritativeStates,
    );

    expect(screen.getByTestId('claimed-idle-active-run')).toBeTruthy();
    expect(screen.queryByTestId('claimed-idle-reason')).toBeNull();
  });
});
