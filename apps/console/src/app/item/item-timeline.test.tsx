import type { ItemTimelineEvent } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ItemTimeline } from './item-timeline';

const r1 = 'org/repo#42/r1';
const r2 = 'org/repo#42/r2';
const r3 = 'org/repo#42/r3';
function event(time: string, label: string, runId?: string): ItemTimelineEvent {
  return { at: '2026-12-21T' + time + 'Z', label, runId };
}
function show(
  events: ItemTimelineEvent[],
  runs: Parameters<typeof ItemTimeline>[0]['runs'] = [],
  waitingRunId?: string,
) {
  render(
    <MantineProvider>
      <ItemTimeline
        waitingRunId={waitingRunId}
        hasConversation
        title="Daily on-duty digest"
        events={events}
        runs={runs}
      />
    </MantineProvider>,
  );
  return within(
    screen.queryByRole('list', { name: 'Work milestones' }) ??
      screen.getByRole('region', { name: 'Timeline' }),
  );
}

describe('item timeline', () => {
  it.each([true, false])(
    'shows one continuity milestone, preserves the log and gates session links (access=%s)',
    (canViewSessions) => {
      const events = [
        'Session resume requested',
        'Session archive restored',
        'Resumed the previous session',
      ].map((label, i) => ({
        ...event('03:00:0' + i, label, r2),
        sessionId: 'sess_1',
      }));
      render(
        <MantineProvider>
          <ItemTimeline
            events={events}
            runs={[]}
            title="Rework"
            hasConversation={false}
            canViewSessions={canViewSessions}
          />
        </MantineProvider>,
      );
      const story = within(
        screen.getByRole('list', { name: 'Work milestones' }),
      );
      expect(story.getAllByRole('listitem')).toHaveLength(1);
      expect(story.getByText('Resumed the previous session')).toBeVisible();
      expect(
        story
          .queryByRole('link', { name: 'Previous session' })
          ?.getAttribute('href'),
      ).toBe(canViewSessions ? '/sessions/sess_1' : undefined);
      fireEvent.click(screen.getByText(/Event log/));
      expect(screen.getByText('Session resume requested')).toBeVisible();
      expect(screen.getByText('Session archive restored')).toBeVisible();
    },
  );

  it('keeps an unconfirmed request distinct from a successful restore', () => {
    const story = show([event('03:00:00', 'Session resume requested', r1)]);
    expect(story.getByText('Restore unconfirmed.')).toBeVisible();
  });

  it('explains repeated setbacks, automatic recovery, a long wait and the actual result', () => {
    const failed = {
      ok: false,
      summary: 'summary-unavailable',
      message: 'invalid-summary',
    };
    const events = [
      event('03:00:00', 'Source observed', r1),
      event('03:00:01', 'Run requested', r1),
      event('03:00:03', 'Run failed', r1),
      event('03:00:03', 'Automatic retry requested', r2),
      event('03:00:04', 'Dispatched', r2),
      event('03:00:05', 'Run failed', r2),
      event('03:00:05', 'Automatic retry requested', r3),
      event('03:00:10', 'Dispatched', r3),
      event('03:08:39', 'Runner claimed work', r3),
      event('03:08:39', 'First worker heartbeat', r3),
      event('03:08:40.123', 'Run succeeded', r3),
      event('03:08:40.234', 'Last session activity', r3),
    ];
    const story = show(events, [
      { runId: r1, result: failed },
      { runId: r2, result: failed },
      {
        runId: r3,
        result: {
          ok: true,
          summary: 'inbox-summary',
          message: 'The backup job needs attention.',
        },
      },
    ]);
    expect(story.getAllByRole('listitem')).toHaveLength(4);
    expect(story.getByText('Daily on-duty digest')).toBeVisible();
    expect(
      story.getByText('Two attempts returned invalid summaries'),
    ).toBeVisible();
    expect(
      story.getByText(/retried automatically after each failure/),
    ).toBeVisible();
    expect(story.getByText(/8m 29s/)).toBeVisible();
    expect(
      story.getByText('The agent generated the inbox summary'),
    ).toBeVisible();
    const output = story.getByRole('link', { name: 'Read full summary' });
    expect(output).toHaveAttribute('href', '#output-org%2Frepo%2342%2Fr3');
    expect(output.closest('li')?.querySelector('time')).toHaveAttribute(
      'datetime',
      '2026-12-21T03:08:40.123Z',
    );
    expect(story.getByText(/The backup job needs attention/)).toBeVisible();
    expect(screen.getByText('First worker heartbeat')).not.toBeVisible();
    fireEvent.click(screen.getByText(/Event log/));
    const log = screen.getByRole('list', { name: 'Recorded events' });
    expect(Array.from(log.querySelectorAll('time'), (t) => t.dateTime)).toEqual(
      events.map((e) => e.at),
    );
    expect(screen.getByText('First worker heartbeat')).toBeVisible();
  });

  it('distinguishes a question, a reply, a result and its later delivery', () => {
    const story = show(
      [
        event('00:00:01', 'Waiting for a reply', r1),
        event('00:01:00', 'Reply received', r2),
        event('00:01:00', 'Session resume requested', r2),
        event('00:01:03', 'Session archive restored', r2),
        event('00:01:05', 'Resumed the previous session', r2),
        event('00:01:10', 'Run succeeded', r2),
        {
          ...event('00:01:11', 'Delivery waiting', r2),
          detail: 'org/repo#123',
        },
        {
          ...event('00:03:14', 'Delivery complete', r2),
          detail: 'org/repo#123',
        },
      ],
      [
        {
          runId: r1,
          result: {
            ok: true,
            summary: 'park',
            message: 'Which volume should I check?',
          },
        },
        {
          runId: r2,
          reply: 'Check the backup volume.',
          result: {
            ok: true,
            message: 'Added a disk alert.',
            ref: 'https://github.com/org/repo/pull/123',
          },
        },
      ],
    );
    expect(story.getByText(/Which volume/)).toBeVisible();
    expect(
      story.getByText('The agent generated the final output'),
    ).toBeVisible();
    expect(
      story.getByRole('link', { name: 'Read full output' }),
    ).toHaveAttribute('href', '#output-org%2Frepo%2342%2Fr2');
    expect(
      story.getByText('The agent waited for a decision (59s)'),
    ).toBeVisible();
    expect(story.getByText('A reply resumed the work')).toBeVisible();
    expect(story.getByText('“Check the backup volume.”')).toBeVisible();
    expect(story.getByText('Resumed the previous session')).toBeVisible();
    expect(story.queryByText('Session archive restored')).toBeNull();
    expect(
      story.getByRole('link', { name: 'View deliverable' }),
    ).toHaveAttribute('href', 'https://github.com/org/repo/pull/123');
    expect(story.getByText(/waiting to merge/)).toBeVisible();
    expect(story.getByText(/org\/repo#123 merged/)).toBeVisible();
  });

  it('separates successive decisions, including an open one, across midnight', () => {
    const story = show(
      [
        event('23:57:00', 'Waiting for a reply', r1),
        event('23:58:00', 'Last session activity', r1),
        { at: '2026-12-22T00:02:15Z', label: 'Reply received', runId: r2 },
        { at: '2026-12-22T00:04:15Z', label: 'Waiting for a reply', runId: r2 },
      ],
      [
        {
          runId: r1,
          result: { ok: true, summary: 'park', message: 'Which service?' },
        },
        {
          runId: r2,
          result: { ok: true, summary: 'park', message: 'Which **region**?' },
        },
      ],
      r2,
    );
    expect(
      story.getByText('The agent waited for a decision (5m 15s)'),
    ).toBeVisible();
    expect(story.getByText('Waiting for a decision')).toBeVisible();
    expect(story.getByText('Which region?')).toBeVisible();
  });

  it.each([
    ['missing run', r3],
    ['different item', 'org/repo#43/r2'],
    ['unknown generation', 'other'],
  ])('does not infer a decision from a follow-up (%s)', (_, id) => {
    const story = show(
      [
        event('00:00:01', 'Waiting for a reply', r1),
        event('00:00:59', 'Reply received', id),
      ],
      [{ runId: r1 }, { runId: id }],
    );
    expect(story.getByText('The agent paused for a decision')).toBeVisible();
    expect(story.getByText('A reply started a follow-up')).toBeVisible();
  });

  it('pairs replies in conversation order even when a higher generation ran earlier', () => {
    const story = show(
      [
        event('00:00:01', 'Run failed', r2),
        event('00:01:00', 'Waiting for a reply', r1),
        event('00:03:30', 'Reply received', r3),
      ],
      [{ runId: r2 }, { runId: r1 }, { runId: r3, reply: 'Use thirty days.' }],
    );
    expect(
      story.getByText('The agent waited for a decision (2m 30s)'),
    ).toBeVisible();
    expect(story.getByText('“Use thirty days.”')).toBeVisible();
  });

  it('does not quote a reply without a visible conversation', () => {
    render(
      <MantineProvider>
        <ItemTimeline
          hasConversation={false}
          title="Backup"
          events={[
            event('00:00:01', 'Waiting for a reply', r1),
            event('00:01:00', 'Reply received', r2),
          ]}
          runs={[{ runId: r1 }, { runId: r2, reply: 'Hidden reply' }]}
        />
      </MantineProvider>,
    );
    expect(screen.getByText('A reply resumed the work')).toBeVisible();
    expect(screen.queryByText(/Hidden reply/)).toBeNull();
  });

  it('keeps closures and dependent work separate from decision replies', () => {
    const story = show(
      [
        event('00:00:01', 'Waiting for a reply', r1),
        event('00:01:00', 'Work item closed'),
        event('00:02:00', 'Reply received', r2),
        event('00:03:00', 'Waiting for dependent work', r2),
      ],
      [{ runId: r1 }, { runId: r2 }],
    );
    expect(story.queryByText(/waited for a decision/i)).toBeNull();
    expect(story.getByText('A reply started a follow-up')).toBeVisible();
    expect(story.getByText(/wait for related work/)).toBeVisible();
  });

  it('does not present a failed message, empty success or question as final output', () => {
    const story = show(
      [
        event('01:00:01', 'Run failed', r1),
        event('01:00:02', 'Run succeeded', r2),
        event('01:00:03', 'Waiting for a reply', r3),
      ],
      [
        { runId: r1, result: { ok: false, message: 'worker log' } },
        { runId: r2, result: { ok: true, message: '   ' } },
        {
          runId: r3,
          result: { ok: true, summary: 'park', message: 'Which storage?' },
        },
      ],
    );
    expect(story.queryByText(/generated/)).toBeNull();
    expect(story.queryByRole('link')).toBeNull();
  });

  it('links recipe reports with their recorded coverage and ignores failed worker logs', () => {
    const recipe = {
      ok: false,
      ref: 'job-result:' + 'a'.repeat(64),
      summary: 'Recipe coverage incomplete',
      message: 'One host was offline.',
    };
    const story = show(
      [
        event('01:00:01', 'Run failed', r1),
        event('01:00:02', 'Run failed', r2),
        event('01:00:03', 'Run succeeded', r3),
      ],
      [
        {
          runId: r1,
          pipeline: 'goose',
          result: { ...recipe, ref: undefined, message: 'worker log' },
        },
        { runId: r2, pipeline: 'goose', result: recipe },
        {
          runId: r3,
          pipeline: 'goose',
          result: {
            ...recipe,
            ok: true,
            summary: 'Recipe completed',
            message: '# Hosts\n\nAll hosts healthy.\n\n| Host | Status |',
          },
        },
      ],
    );
    expect(story.queryByText('worker log')).toBeNull();
    expect(story.getByText('One host was offline.')).toBeVisible();
    expect(story.getByText('All hosts healthy.')).toBeVisible();
    expect(
      story.getByText('The recipe returned a report with incomplete coverage'),
    ).toBeVisible();
    expect(
      story.getByRole('link', { name: 'Read partial report' }),
    ).toHaveAttribute('href', '#output-' + encodeURIComponent(r2));
    expect(
      story.getByRole('link', { name: 'Read full report' }),
    ).toHaveAttribute('href', '#output-' + encodeURIComponent(r3));
  });

  it('labels a report recovered after provider exit', () => {
    const story = show(
      [event('01:00:02', 'Run succeeded', r1)],
      [
        {
          runId: r1,
          result: {
            ok: true,
            summary: 'report',
            message: 'Findings',
            recoveredAfterProviderExit: 1,
          },
        },
      ],
    );
    expect(story.getByText(/recovered.*may be incomplete/i)).toBeVisible();
    expect(
      story.getByRole('link', { name: 'Read recovered report' }),
    ).toBeVisible();
  });

  it('labels the link as a preview if the full answer could not be loaded', () => {
    const story = show(
      [event('01:00:02', 'Run succeeded', r1)],
      [
        {
          runId: r1,
          result: {
            ok: true,
            summary: 'report',
            message: 'Partial result',
            messageOverflow: {
              sha256: 'a'.repeat(64),
              chars: 50000,
              bytes: 50000,
              chunks: 1,
            },
          },
        },
      ],
    );
    expect(story.getByRole('link', { name: 'Read preview' })).toBeVisible();
    expect(story.queryByText('Read full report')).toBeNull();
  });

  it('links a generated handoff to its action list even without a message', () => {
    const story = show(
      [event('01:00:02', 'Run succeeded', r2)],
      [
        {
          runId: r2,
          result: {
            ok: true,
            summary: 'handoff-summary',
            humanNeededActions: [{ text: 'Choose storage.' }],
          },
        },
      ],
    );
    expect(
      story.getByRole('link', { name: 'Read full summary' }),
    ).toHaveAttribute('href', '#output-org%2Frepo%2342%2Fr2');
  });

  it('preserves interleaved attempts and never borrows a claim or result across runs', () => {
    const story = show(
      [
        event('00:00:00', 'Run requested', r1),
        event('00:00:00', 'Dispatched', r1),
        event('00:02:00', 'Runner claimed work', r2),
        event('00:02:01', 'Run failed', r1),
        event('00:02:02', 'Run failed', r2),
        event('00:02:03', 'Work item closed'),
      ],
      [
        {
          runId: r1,
          result: {
            ok: false,
            summary: 'runner-failed',
            message: 'raw log line',
          },
        },
      ],
    );
    expect(story.queryByText(/waited|ready|raw log/)).toBeNull();
    expect(story.getAllByText(/failed/i)).toHaveLength(2);
    expect(story.getByText('The work item was closed')).toBeVisible();
  });

  it('keeps different setbacks separate and does not treat ordinary failure events as retries', () => {
    const story = show(
      [
        event('03:00:00', 'Run failed', r1),
        event('03:00:00', 'Automatic retry requested', r2),
        event('03:00:01', 'Run failed', r2),
      ],
      [
        { runId: r1, result: { ok: false, summary: 'runner-failed' } },
        { runId: r2, result: { ok: false, summary: 'agent-timeout' } },
      ],
    );
    expect(story.getByText('The runner failed')).toBeVisible();
    expect(story.getByText('The agent ran out of time')).toBeVisible();
  });

  it('shows progress on active work only when the provider actually started', () => {
    const story = show(
      [
        event('03:00:00', 'Run requested', r1),
        event('03:00:10', 'Dispatched', r1),
        event('03:00:11', 'Runner claimed work', r1),
        event('03:00:12', 'Provider process started', r1),
        event('03:01:00', 'Dispatched', r2),
      ],
      [
        { runId: r1, state: 'running' },
        { runId: r2, state: 'running' },
      ],
    );
    expect(story.getByText('The agent started working')).toBeVisible();
    expect(story.getAllByRole('listitem')).toHaveLength(2);
  });

  it('keeps exact UTC times when only partial history is available', () => {
    show([
      {
        at: '2026-12-20T23:14:00.123-04:00',
        runId: r1,
        label: 'Session started',
      },
      { at: '2026-12-22T01:00:00Z', label: 'Source observed' },
    ]);
    fireEvent.click(screen.getByText(/Event log/));
    expect(screen.getByText('2026-12-21 03:14:00.123')).toBeVisible();
    expect(screen.getByText('2026-12-22 01:00:00')).toBeVisible();
  });
});
