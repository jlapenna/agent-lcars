import type { ItemView } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SessionRow } from '../session-row';
import { RunsTable, TaskDetailHistory } from './task-detail-history';

const item: ItemView = {
  id: 'work-or-github-key',
  state: 'parked',
  spec: {
    title: 'Retention',
    description: 'Choose retention.',
    pipeline: 'codex',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'github:jlapenna', channel: 'github' },
  createdAt: '2026-10-09T00:00:00Z',
  updatedAt: '2026-10-09T01:00:00Z',
  runs: [
    {
      runId: 'r1',
      pipeline: 'codex',
      state: 'finished',
      createdAt: '2026-10-09T00:00:00Z',
      updatedAt: '2026-10-09T00:30:00Z',
      result: {
        ok: true,
        summary: 'park',
        message: 'Which window?',
        ref: 'https://github.com/jlapenna/agent-lcars/pull/1',
      },
    },
    {
      runId: 'r2',
      pipeline: 'codex',
      state: 'finished',
      createdAt: '2026-10-09T00:30:00Z',
      updatedAt: '2026-10-09T01:00:00Z',
      reply: '30 days.',
      replyChannel: 'console',
      replyPrincipal: 'github:jlapenna',
      result: { ok: true, summary: 'park', ref: 'javascript:alert(1)' },
    },
  ],
  sessions: [
    {
      sessionId: 'session/a',
      runId: 'r1',
      title: 'Retention discussion',
      startedAt: '2026-10-09T00:00:00Z',
      lastActivityAt: '2026-10-09T00:30:00Z',
    },
  ],
};

describe('TaskDetailHistory', () => {
  it('names a partial recipe report and preserves its related links without listing the digest', () => {
    const run = {
      ...item.runs[0],
      pipeline: 'goose',
      result: {
        ok: false,
        summary: 'Recipe coverage incomplete',
        message: '# Backup capacity\n\nOne host was offline.',
        ref: 'job-result:' + 'a'.repeat(64),
        relatedRefs: ['https://example.org/evidence'],
      },
    };
    render(
      <MantineProvider>
        <TaskDetailHistory
          item={{ ...item, runs: [run] }}
          canViewSessions={false}
        />
      </MantineProvider>,
    );
    const panel = within(screen.getByTestId('task-deliverables'));
    expect(panel.getByText('Backup capacity')).toBeVisible();
    expect(panel.getByText('Incomplete coverage')).toBeVisible();
    expect(
      panel.getByRole('link', { name: 'Read partial report' }),
    ).toHaveAttribute('href', '#output-r1');
    expect(
      panel.getByRole('link', { name: 'https://example.org/evidence' }),
    ).toBeVisible();
    expect(panel.queryByText(/job-result:/)).toBeNull();
    const turn = within(screen.getByTestId('agent-turn'));
    expect(
      turn.getByRole('heading', { name: 'Backup capacity' }),
    ).toBeVisible();
    expect(turn.getByText('Incomplete coverage')).toBeVisible();
  });

  it('shows rounds, sessions and safe deliverables', () => {
    render(
      <MantineProvider>
        <TaskDetailHistory item={item} canViewSessions />
      </MantineProvider>,
    );
    expect(screen.getByText('Choose retention.')).toBeInTheDocument();
    expect(screen.getByText('Which window?')).toBeInTheDocument();
    expect(screen.getByText('30 days.')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Retention discussion' }),
    ).toHaveAttribute('href', '/sessions/session%2Fa');
    const deliverables = within(screen.getByTestId('task-deliverables'));
    expect(deliverables.getByRole('link')).toHaveAttribute(
      'href',
      'https://github.com/jlapenna/agent-lcars/pull/1',
    );
    expect(deliverables.getByText('javascript:alert(1)')).toBeInTheDocument();
    expect(deliverables.getAllByRole('link')).toHaveLength(1);
  });

  it('keeps the sections in the item page order', () => {
    render(
      <MantineProvider>
        <TaskDetailHistory item={item} canViewSessions />
      </MantineProvider>,
    );
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent),
    ).toEqual(['Conversation', 'Deliverables', 'Runs', 'Sessions']);
  });

  it('names sessions without linking them when sessions are not viewable', () => {
    render(
      <MantineProvider>
        <TaskDetailHistory item={item} canViewSessions={false} />
      </MantineProvider>,
    );
    expect(screen.getAllByText('Retention discussion').length).toBeGreaterThan(
      0,
    );
    expect(
      screen.queryByRole('link', { name: 'Retention discussion' }),
    ).toBeNull();
  });

  it('shows both exact artifacts in deliverables and run history', () => {
    const blocker =
      'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-99';
    const run = {
      ...item.runs[0],
      result: { ...item.runs[0].result!, relatedRefs: [blocker] },
    };
    render(
      <MantineProvider>
        <TaskDetailHistory item={{ ...item, runs: [run] }} canViewSessions />
      </MantineProvider>,
    );
    expect(
      within(screen.getByTestId('task-deliverables')).getByRole('link', {
        name: blocker,
      }),
    ).toHaveAttribute('href', blocker);
    expect(
      screen
        .getAllByRole('link')
        .filter((link) => link.getAttribute('href') === blocker),
    ).toHaveLength(3);
  });
});

function renderRuns(runs: Parameters<typeof RunsTable>[0]['runs']) {
  render(
    <MantineProvider>
      <RunsTable runs={runs} />
    </MantineProvider>,
  );
}

describe('RunsTable', () => {
  it('shows the QueueExecutor and claimed-by line for a claimed run', () => {
    renderRuns([
      {
        runId: 'work:x/r1',
        state: 'running',
        pipeline: 'claude',
        createdAt: '2026-08-27T00:00:00.000Z',
        updatedAt: '2026-08-27T00:00:00.000Z',
        queue: { state: 'claimed', claimedBy: 'runner-pike-1' },
      },
    ]);
    expect(screen.getByText('Queue executor · claude')).toBeInTheDocument();
    expect(screen.getByText(/claimed by runner-pike-1/u)).toBeInTheDocument();
  });

  it('shows QueueExecutor for every run', () => {
    renderRuns([
      {
        runId: 'gh:x/r1',
        state: 'running',
        pipeline: 'claude',
        createdAt: '2026-08-27T00:00:00.000Z',
        updatedAt: '2026-08-27T00:00:00.000Z',
      },
    ]);
    expect(screen.getByText('Queue executor · claude')).toBeInTheDocument();
  });
});

const session: ItemView['sessions'][number] = {
  sessionId: 'sess_1',
  runId: 'work:x/r1',
  startedAt: '2026-08-27T00:00:00.000Z',
  lastActivityAt: '2026-08-27T00:05:00.000Z',
};

function renderSessions(pinned: boolean) {
  render(
    <MantineProvider>
      <SessionRow
        form="card"
        itemSession={session}
        pinned={pinned}
        canViewSessions
      />
    </MantineProvider>,
  );
}

describe('SessionRow on the item page', () => {
  it('shows a pinned badge for a session of an open item', () => {
    renderSessions(true);
    expect(screen.getByText('pinned')).toBeInTheDocument();
  });

  it('shows no pinned badge for a session of a settled item', () => {
    renderSessions(false);
    expect(screen.queryByText('pinned')).not.toBeInTheDocument();
  });
});
