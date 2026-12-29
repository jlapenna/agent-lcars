import { describe, expect, it } from 'vitest';

import {
  ARCHIVE_SESSION_MSG,
  ARCHIVE_STATUS_MSG,
} from '../archive/archive-status';
import { SHARE_RETRY_INITIAL_MS } from '../transcript-sharer';
import { DeliveryMetrics } from './metrics';
import { SessionArchiveSupervisor } from './session-archive-supervisor';

function harness(mode: 'off' | 'dry_run' | 'upload') {
  let now = Date.now();
  let started = 0;
  let line: (line: string) => void = () => undefined;
  let exit: () => void = () => undefined;
  const metrics = new DeliveryMetrics();
  const supervisor = new SessionArchiveSupervisor({
    mode: () => mode,
    start: () => {
      started += 1;
      return {
        onLine: (listener) => {
          line = listener;
        },
        onExit: (listener) => {
          exit = listener;
        },
        stop: () => undefined,
      };
    },
    metrics,
    log: () => undefined,
    now: () => now,
  });
  return {
    supervisor,
    metrics,
    started: () => started,
    print: (record: unknown) => line(JSON.stringify(record)),
    exit: () => exit(),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('SessionArchiveSupervisor', () => {
  it.each(['off', 'dry_run'] as const)(
    'starts nothing and reports %s',
    async (mode) => {
      const t = harness(mode);
      t.supervisor.tick();
      expect(t.started()).toBe(0);
      expect(await t.metrics.render()).toContain(
        `lcars_events_agent_archive_state{state="${mode}"} 1`,
      );
    },
  );

  it('publishes what the archiver reports', async () => {
    const t = harness('upload');
    t.supervisor.tick();
    t.print({
      msg: ARCHIVE_SESSION_MSG,
      agent: 'codex',
      outcome: 'uploaded',
    });
    t.print({
      msg: ARCHIVE_STATUS_MSG,
      state: 'running',
      waitingSince: { codex: 0, 'claude-code': Date.now() - 3_600_000 },
      gaps: { codex: { excluded: 2 } },
      lastSuccessAt: 1_800_000_000_000,
    });
    const text = await t.metrics.render();
    expect(text).toContain('archive_state{state="running"} 1');
    expect(text).toContain('archive_oldest_waiting_seconds{agent="codex"} 0');
    expect(text).toMatch(
      /archive_oldest_waiting_seconds\{agent="claude-code"\} 36\d\d/u,
    );
    expect(text).toContain('archive_last_success_timestamp_seconds 1800000000');
    expect(text).toContain('archive_gaps{agent="codex",reason="excluded"} 2');
    expect(text).toContain(
      'archive_sessions_total{agent="codex",outcome="uploaded"} 1',
    );
    expect(text).toContain(
      'archive_sessions_total{agent="claude-code",outcome="failed"} 0',
    );
  });

  it('stays failed through a restart until a pass works', () => {
    const t = harness('upload');
    t.supervisor.tick();
    t.exit();
    expect(t.metrics.archive.state).toBe('failed');
    t.advance(SHARE_RETRY_INITIAL_MS);
    t.supervisor.tick();
    expect(t.started()).toBe(2);
    expect(t.metrics.archive.state).toBe('failed');
    t.print({ msg: ARCHIVE_STATUS_MSG, state: 'running' });
    expect(t.metrics.archive.state).toBe('running');
  });
});
