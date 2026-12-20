import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentRun } from '../lib/agent-activity';
import type { CliSession } from '../lib/cli-sessions';
import { runItemHref } from './agent-activity-panel';
import {
  ActiveDispatchesPanel,
  CliSessionsPanel,
  RecentCompletionsPanel,
} from './ops-panels';

const now = Date.parse('2026-10-14T08:00:00Z');

function run(id: string, pipeline: AgentRun['pipeline']): AgentRun {
  return {
    id,
    repo: { owner: 'jlapenna', name: 'agent-lcars' },
    pipeline,
    status: 'in_progress',
    url: 'https://github.com/jlapenna/agent-lcars/issues/1',
    displayTitle: '#1: console',
    issueNumber: 1,
    createdAt: '2026-10-14T07:50:00Z',
    updatedAt: '2026-10-14T07:59:00Z',
    elapsedSeconds: 600,
  };
}

describe('ActiveDispatchesPanel', () => {
  afterEach(() => vi.restoreAllMocks());

  it("heads the panel with the mockup's agent split and read age", () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    render(
      <MantineProvider>
        <ActiveDispatchesPanel
          liveRuns={[run('a', 'claude'), run('b', 'claude'), run('c', 'codex')]}
          updatedAt="2026-10-14T07:56:00Z"
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('current-work')).toHaveTextContent(
      'claude 2 · codex 1 · updated 4m ago',
    );
  });

  it('omits the separator when no run is live', () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    render(
      <MantineProvider>
        <ActiveDispatchesPanel liveRuns={[]} updatedAt="2026-10-14T07:56:00Z" />
      </MantineProvider>,
    );
    const head = screen.getByTestId('current-work');
    expect(head).toHaveTextContent('updated 4m ago');
    expect(head).not.toHaveTextContent('· updated');
  });

  it('counts logical tasks in flight apart from the queue by stage', () => {
    const second = { ...run('b', 'codex'), issueNumber: 2 };
    render(
      <MantineProvider>
        <ActiveDispatchesPanel
          lifecycle={{ queue: { queued: 3, claimed: 1, running: 2 } }}
          liveRuns={[
            { ...run('a', 'claude'), status: 'running' },
            { ...run('a2', 'codex'), status: 'queued' },
            { ...second, status: 'queued' },
          ]}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('metric-logical-tasks')).toHaveTextContent(
      '2 tasks in flight',
    );
    // The shown runs' attempts, beside the tasks they work (#306).
    expect(screen.getByTestId('metric-queued-attempts')).toHaveTextContent(
      '2 queued runs',
    );
    expect(screen.getByTestId('metric-running-attempts')).toHaveTextContent(
      '1 running run',
    );
    expect(screen.getByTestId('queue-lifecycle')).toHaveTextContent(
      '3 queued · 1 claimed · 2 running',
    );
  });

  it('marks a failed live-run read unavailable rather than zero', () => {
    render(
      <MantineProvider>
        <ActiveDispatchesPanel
          liveRuns={[]}
          unavailable
          lifecycle={{ queue: { queued: 3, claimed: 1, running: 2 } }}
        />
      </MantineProvider>,
    );
    const panel = screen.getByTestId('current-work');
    expect(panel).toHaveTextContent('Live run activity unavailable.');
    expect(panel).not.toHaveTextContent('No agent runs queued or running.');
    expect(screen.getByTestId('metric-logical-tasks')).toHaveTextContent(
      '— tasks in flight',
    );
    expect(screen.getByTestId('metric-queued-attempts')).toHaveTextContent(
      '— queued runs',
    );
    expect(screen.getByTestId('metric-running-attempts')).toHaveTextContent(
      '— running runs',
    );
    expect(panel).not.toHaveTextContent(/\b0 tasks/);
  });

  it('marks an unread queue unavailable rather than empty', () => {
    render(
      <MantineProvider>
        <ActiveDispatchesPanel lifecycle={{}} liveRuns={[]} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('dispatch-lifecycle')).toHaveTextContent(
      '0 tasks in flight · 0 queued runs · 0 running runs · queue unavailable',
    );
    expect(screen.queryByTestId('queue-lifecycle')).toBeNull();
  });

  it('omits the lifecycle line unless asked', () => {
    render(
      <MantineProvider>
        <ActiveDispatchesPanel liveRuns={[run('a', 'claude')]} />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('dispatch-lifecycle')).toBeNull();
  });
});

describe('RecentCompletionsPanel', () => {
  it("heads the panel with the mockup's merged count when one is given", () => {
    render(
      <MantineProvider>
        <RecentCompletionsPanel
          runs={[{ ...run('a', 'claude'), status: 'completed' }]}
          merged="14 merged · 24h"
        />
      </MantineProvider>,
    );
    const head = screen.getByTestId('latest-outcomes');
    expect(head).toHaveTextContent('14 merged · 24h');
    expect(head).toHaveTextContent('last 1');
  });

  it('keeps the item page one click away where a row selects', () => {
    render(
      <MantineProvider>
        <RecentCompletionsPanel
          runs={[
            { ...run('a', 'claude'), status: 'completed' },
            {
              ...run('b', 'codex'),
              status: 'completed',
              issueNumber: undefined,
            },
          ]}
          selectHrefFor={(r) => `/sessions?sel=run%3A${r.id}`}
        />
      </MantineProvider>,
    );
    const links = screen.getAllByTestId('finished-run-item-link');
    // Only the run with an issue has an item page.
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute(
      'href',
      runItemHref({ ...run('a', 'claude'), status: 'completed' }),
    );
  });

  it('marks a failed run read unavailable rather than zero', () => {
    render(
      <MantineProvider>
        <RecentCompletionsPanel runs={[]} unavailable />
      </MantineProvider>,
    );
    const panel = screen.getByTestId('latest-outcomes');
    expect(panel).toHaveTextContent('—');
    expect(panel).not.toHaveTextContent('0 succeeded');
    expect(panel).toHaveTextContent('Finished runs unavailable.');
  });

  it('counts the listed runs when no merged count is given', () => {
    render(
      <MantineProvider>
        <RecentCompletionsPanel runs={[]} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('latest-outcomes')).toHaveTextContent(
      '0 succeeded · last 0',
    );
  });
});

function makeCliSession(overrides: Partial<CliSession> = {}): CliSession {
  return {
    sessionId: 'session-1',
    liveness: 'live',
    agent: 'claude-code',
    host: 'pike',
    turns: 4,
    totalTokens: 1200,
    startedAt: '2026-10-14T07:50:00Z',
    lastActivityAt: '2026-10-14T07:59:00Z',
    ...overrides,
  };
}

describe('CliSessionsPanel', () => {
  it('marks a failed session read unavailable rather than zero', () => {
    render(
      <MantineProvider>
        <CliSessionsPanel sessions={[]} unavailable />
      </MantineProvider>,
    );
    const panel = screen.getByTestId('cli-sessions-panel');
    expect(panel).toHaveTextContent('—');
    expect(panel).toHaveTextContent('CLI session telemetry unavailable.');
    expect(panel).not.toHaveTextContent('No interactive sessions');
  });

  it('discloses the host sessions a repository filter left out', () => {
    render(
      <MantineProvider>
        <CliSessionsPanel
          sessions={[
            makeCliSession({ sessionId: 'a' }),
            makeCliSession({ sessionId: 'b' }),
          ]}
          hiddenHostSessions={3}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('cli-session-a')).toBeTruthy();
    expect(screen.getByTestId('cli-session-b')).toBeTruthy();
    expect(screen.getByTestId('cli-sessions-hidden')).toHaveTextContent(
      '3 host sessions naming no repository are hidden by the repository filter.',
    );
  });

  it('says what an empty panel means when the filter hid host sessions', () => {
    render(
      <MantineProvider>
        <CliSessionsPanel sessions={[]} hiddenHostSessions={1} />
      </MantineProvider>,
    );
    expect(
      screen.getByText(
        'No interactive sessions are attributed to this repository.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('cli-sessions-hidden')).toHaveTextContent(
      '1 host session naming no repository is hidden by the repository filter.',
    );
  });

  it('keeps the plain empty message when nothing is hidden', () => {
    render(
      <MantineProvider>
        <CliSessionsPanel sessions={[]} hiddenHostSessions={0} />
      </MantineProvider>,
    );
    expect(
      screen.getByText('No interactive sessions live or idle.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('cli-sessions-hidden')).toBeNull();
  });

  it('links the disclosure to the session list without the repository filter', () => {
    render(
      <MantineProvider>
        <CliSessionsPanel
          sessions={[makeCliSession()]}
          hiddenHostSessions={4}
          allSessionsHref="/sessions?source=cli&agent=claude"
        />
      </MantineProvider>,
    );
    const note = screen.getByTestId('cli-sessions-hidden');
    expect(note.querySelector('a')).toHaveAttribute(
      'href',
      '/sessions?source=cli&agent=claude',
    );
  });
});
