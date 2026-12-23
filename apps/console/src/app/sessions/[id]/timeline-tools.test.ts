import type { TranscriptTimelineEvent as Event } from '@agent-lcars/telemetry';
import { readAtif } from '@assistant-ui/trajectory';
import { describe, expect, it } from 'vitest';

import {
  exportAtif,
  loadedEvents,
  matchesRow,
  timelineRows,
} from './timeline-tools';

describe('timeline navigation and ATIF', () => {
  const calls: Event[] = [
    { kind: 'tool_use', name: 'read', callId: 'a', inputJson: '{}' },
    {
      kind: 'tool_use',
      name: 'shell',
      callId: 'b',
      inputJson: '{"command":"false"}',
    },
    { kind: 'tool_result', callId: 'b', content: 'missing', isError: true },
    { kind: 'tool_result', callId: 'a', content: 'done' },
    { kind: 'result', subtype: 'interrupted', isError: false },
  ];
  it('finds a failed result by tool inside a collapsed subagent', () => {
    const rows = timelineRows(
      loadedEvents([
        {
          kind: 'elision',
          elidedCount: 1,
          events: [{ kind: 'sidechain-group', events: calls }],
        },
      ]),
    );
    expect(
      rows.filter((row) => matchesRow(row, 'missing', 'shell')),
    ).toMatchObject([{ depth: 1, failure: true }]);
    expect(rows.filter((row) => matchesRow(row, 'missing', 'read'))).toEqual(
      [],
    );
  });
  it('round trips actions, terminal results and partial-window provenance', () => {
    const doc = readAtif(exportAtif(calls, 'opencode', 's', true));
    expect(
      doc.sessions?.[0]?.session.extensions?.['net.jlapenna.lcars'],
    ).toMatchObject({ partial: true });
    expect(doc.trajectories[0].steps).toMatchObject([
      { actions: [{ name: 'read', output: [{ text: 'done' }] }] },
      {
        actions: [
          { name: 'shell', errored: true, output: [{ text: 'missing' }] },
        ],
      },
      { source: 'system', content: [{ text: 'Result: interrupted' }] },
    ]);
  });
  it('preserves paired calls after an orphan, without guessing duplicate IDs', () => {
    const steps = readAtif(
      exportAtif([calls[3], calls[1], calls[2]], 'codex', 's', true),
    ).trajectories[0].steps;
    expect(steps[1].actions?.[0]).toMatchObject({
      name: 'shell',
      errored: true,
    });
    expect(
      timelineRows([calls[1], calls[1], calls[2]])[2].tool,
    ).toBeUndefined();
  });
  it('preserves orphaned output as an independent step', () => {
    const step = readAtif(exportAtif([calls[2]], 'codex', 's', true))
      .trajectories[0].steps[0];
    expect(step.actions).toBeUndefined();
    expect(step.content?.[0].text).toContain('missing');
  });
});
