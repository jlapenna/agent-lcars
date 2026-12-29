import { describe, expect, it } from 'vitest';

import {
  SHARE_RETRY_INITIAL_MS,
  SHARE_RETRY_MAX_MS,
  SHARER_SNAPSHOT_MSG,
  SHARER_STATUS_MSG,
} from '../transcript-sharer';
import type { ChildAgent } from './child-supervisor';
import { DeliveryMetrics } from './metrics';
import { TranscriptSharingSupervisor } from './transcript-sharing-supervisor';

function harness() {
  let now = 1_000_000;
  let consent = true;
  const started: {
    line: (line: string) => void;
    exit: () => void;
    stopped: boolean;
  }[] = [];
  const metrics = new DeliveryMetrics();
  const logs: Record<string, unknown>[] = [];
  const supervisor = new TranscriptSharingSupervisor({
    consentStands: () => consent,
    start: (): ChildAgent => {
      const process: (typeof started)[number] = {
        line: () => undefined,
        exit: () => undefined,
        stopped: false,
      };
      started.push(process);
      return {
        onLine: (listener) => {
          process.line = listener;
        },
        onExit: (listener) => {
          process.exit = listener;
        },
        stop: () => {
          process.stopped = true;
        },
      };
    },
    metrics,
    log: (record) => logs.push(record),
    now: () => now,
  });
  return {
    supervisor,
    metrics,
    started,
    logs,
    setConsent: (next: boolean) => {
      consent = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('TranscriptSharingSupervisor', () => {
  it('stays off and starts nothing without consent', () => {
    const t = harness();
    t.setConsent(false);
    t.supervisor.tick();
    expect(t.started).toEqual([]);
    expect(t.metrics.transcriptSharing).toBe('off');
  });

  it('runs one sharer while consent stands and publishes what it reports', async () => {
    const t = harness();
    t.supervisor.tick();
    t.supervisor.tick();
    expect(t.started).toHaveLength(1);
    expect(t.metrics.transcriptSharing).toBe('running');
    t.started[0].line(
      JSON.stringify({ msg: SHARER_STATUS_MSG, following: 3, retrying: 1 }),
    );
    expect(t.metrics.transcriptSharingSessions).toEqual({
      following: 3,
      retrying: 1,
    });
    t.started[0].line(
      JSON.stringify({ msg: SHARER_SNAPSHOT_MSG, outcome: 'archived' }),
    );
    t.started[0].line('not json');
    const text = await t.metrics.render();
    expect(text).toContain(
      'lcars_events_agent_transcript_sharing{state="running"} 1',
    );
    expect(text).toContain(
      'lcars_events_agent_transcript_sharing_sessions{state="following"} 3',
    );
    expect(text).toContain(
      'lcars_events_agent_transcript_sharing_snapshots_total{outcome="archived"} 1',
    );
  });

  it('restarts a sharer that exits while consent stands, after a delay', () => {
    const t = harness();
    t.supervisor.tick();
    t.started[0].exit();
    expect(t.metrics.transcriptSharing).toBe('failed');
    expect(t.metrics.transcriptSharingSessions).toEqual({
      following: 0,
      retrying: 0,
    });
    t.supervisor.tick();
    expect(t.started).toHaveLength(1);
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    expect(t.started).toHaveLength(2);
    expect(t.metrics.transcriptSharing).toBe('running');
  });

  it('doubles the delay for a sharer that keeps exiting, and starts over after a healthy run', () => {
    const t = harness();
    t.supervisor.tick();
    // It prints its first status, then dies: that is not a recovery.
    t.started[0].line(
      JSON.stringify({ msg: SHARER_STATUS_MSG, following: 0, retrying: 0 }),
    );
    t.started[0].exit();
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    t.started[1].line(
      JSON.stringify({ msg: SHARER_STATUS_MSG, following: 0, retrying: 0 }),
    );
    t.started[1].exit();
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    expect(t.started).toHaveLength(2);
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    expect(t.started).toHaveLength(3);
    // Ten minutes up, then an exit: back to the first delay.
    t.advance(SHARE_RETRY_MAX_MS);
    t.started[2].exit();
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    expect(t.started).toHaveLength(4);
  });

  it('ignores a line from a sharer that has already been replaced', () => {
    const t = harness();
    t.supervisor.tick();
    const old = t.started[0];
    old.exit();
    old.line(
      JSON.stringify({ msg: SHARER_STATUS_MSG, following: 9, retrying: 9 }),
    );
    expect(t.metrics.transcriptSharingSessions).toEqual({
      following: 0,
      retrying: 0,
    });
  });

  it('stops the sharer when consent is withdrawn, and is off once it has exited', () => {
    const t = harness();
    t.supervisor.tick();
    t.setConsent(false);
    t.supervisor.tick();
    expect(t.started[0].stopped).toBe(true);
    // Still removing its live windows.
    expect(t.metrics.transcriptSharing).toBe('running');
    t.started[0].exit();
    expect(t.metrics.transcriptSharing).toBe('off');
    // Granted again: it starts at once, with no leftover delay.
    t.setConsent(true);
    t.supervisor.tick();
    expect(t.started).toHaveLength(2);
  });
});
