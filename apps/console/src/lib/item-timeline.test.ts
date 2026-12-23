import type { Run } from '@agent-lcars/orchestrator';
import { describe, expect, it } from 'vitest';

import { itemTimeline } from './item-timeline';

const start = '2026-12-21T03:14:00Z';
const retry = '2026-12-21T03:15:00.000Z';
const run: Run = {
  runId: 'work:x/r9',
  task: { workId: 'x' },
  state: 'lost',
  pipeline: 'codex',
  requestId: '9',
  params: { mode: 'reply', reply: 'private question' },
  createdAt: start,
  updatedAt: retry,
  leaseExpiresAt: retry,
  events: [
    {
      at: start,
      by: 'request',
      to: 'pending',
      intervention: { kind: 'work-api-reply', principal: 'github:joe' },
    },
    { at: start, by: 'dispatch', to: 'running' },
    {
      at: retry,
      by: 'expiry',
      to: 'lost',
      note: 'first heartbeat deadline exceeded',
    },
  ],
};

describe('item timeline', () => {
  it('interleaves all rounds and preserves simultaneous transitions, including a retry of a reply', () => {
    const next: Run = {
      ...run,
      runId: 'work:x/r10',
      createdAt: retry,
      state: 'running',
      requestSource: 'auto-retry',
      events: [
        { at: retry, by: 'request', to: 'pending' },
        { at: retry, by: 'dispatch', to: 'running' },
        { at: retry, by: 'executor', to: 'running', note: 'booted' },
      ],
    };
    const events = itemTimeline([next, run], {
      sessions: [
        {
          runId: run.runId,
          sessionId: 's1',
          startedAt: '2026-12-21T03:14:02Z',
          lastActivityAt: '2026-12-21T03:15:03Z',
          transcriptGcsUri: 'private transcript',
        },
      ],
    });
    expect(events.map((e) => e.label)).toEqual([
      'Reply received',
      'Dispatched',
      'Session started',
      'Run lost',
      'Automatic retry requested',
      'Dispatched',
      'Worker update',
      'Last session activity',
    ]);
    expect(events[0]?.detail).toContain('github:joe');
    expect(events[3]?.detail).toContain('first heartbeat deadline exceeded');
    expect(events[4]?.runId).toBe(next.runId);
    expect(events.at(-1)?.runId).toBe(run.runId);
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('uses recorded clocks even with no transitions, skips bad telemetry and never infers a result or provider start', () => {
    const events = itemTimeline(
      [
        {
          ...run,
          events: [],
          queue: { state: 'retired', claimedAt: start, tokenHash: 'private' },
          sourceRevision: {
            key: 'revision',
            input: {},
            observedAt: { github: '2026-12-21T03:13:00Z' },
          },
        },
      ],
      {
        closedAt: retry,
        sessions: [
          {
            sessionId: 's',
            runId: run.runId,
            startedAt: 'bad',
            lastActivityAt: 'unknown',
          },
        ],
      },
    );
    expect(events.map((e) => e.label)).toEqual([
      'Source observed',
      'Run admitted',
      'Runner claimed work',
      'Work item closed',
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  });
  it('keeps new source observations before admission without recounting a retry', () => {
    const sourceRevision = {
      key: 'v1',
      input: {},
      observedAt: { github: start },
    };
    const events = itemTimeline(
      [
        { ...run, sourceRevision },
        {
          ...run,
          runId: 'work:x/r10',
          sourceRevision,
          createdAt: retry,
          events: [],
        },
      ],
      undefined,
      { sourceObservedAt: { github: retry } },
    );
    expect(events.filter((e) => e.label === 'Source observed')).toEqual([
      {
        at: start,
        label: 'Source observed',
        detail: 'github',
        runId: run.runId,
      },
      { at: retry, label: 'Source observed', detail: 'github' },
    ]);
  });

  it('retains the previous accepted provider when the latest request was refused', () => {
    const events = itemTimeline([run], {
      sessions: [],
      providerRouting: {
        actor: 'joe',
        status: 'refused',
        requestedAt: retry,
        requestId: 'label',
        requestedPipeline: 'claude',
        effectivePipeline: 'codex',
        fromRunId: run.runId,
        acceptedGeneration: {
          runId: run.runId,
          pipeline: 'codex',
          requestedAt: start,
        },
      },
    });
    expect(
      events.filter((e) => e.label.startsWith('Provider change')),
    ).toMatchObject([
      { at: start, label: 'Provider change accepted', runId: run.runId },
      { at: retry, label: 'Provider change refused', runId: run.runId },
    ]);
  });
});
