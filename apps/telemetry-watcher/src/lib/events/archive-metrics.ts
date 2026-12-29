import { asRecord, isSessionAgent } from '@agent-lcars/telemetry';
import { Counter, Gauge, type Registry } from 'prom-client';

import type { ArchiveStatus } from '../archive/archive-status';
import { GAP_REASONS } from '../archive/ledger';

const ARCHIVE_STATES = ['off', 'dry_run', 'running', 'failed'] as const;

/** The archiver's metrics, kept by the events agent. */
export class ArchiveMetrics {
  state: (typeof ARCHIVE_STATES)[number] = 'off';
  private status: Omit<ArchiveStatus, 'state'> = { waitingSince: {}, gaps: {} };
  private readonly sessions: Counter<'agent' | 'outcome'>;

  constructor(registry: Registry, prefix: string, now = Date.now) {
    const registers = [registry];
    const current = () => this;
    new Gauge({
      name: `${prefix}_archive_state`,
      help: 'Session archiver, 1 for the current state: off (a key is missing); dry_run (no agent may upload yet); running; failed (settings unreadable, no upload worked, or it exited).',
      labelNames: ['state'] as const,
      registers,
      collect() {
        for (const state of ARCHIVE_STATES)
          this.set({ state }, current().state === state ? 1 : 0);
      },
    });
    new Gauge({
      name: `${prefix}_archive_oldest_waiting_seconds`,
      help: 'Age of the oldest session change due for upload; 0 when none is.',
      labelNames: ['agent'] as const,
      registers,
      collect() {
        this.reset();
        for (const [agent, since] of Object.entries(
          current().status.waitingSince,
        ))
          this.set({ agent }, since ? Math.max(0, (now() - since) / 1000) : 0);
      },
    });
    new Gauge({
      name: `${prefix}_archive_last_success_timestamp_seconds`,
      help: 'Unix time of the last completed archive pass; 0 before the first.',
      registers,
      collect() {
        this.set((current().status.lastSuccessAt ?? 0) / 1000);
      },
    });
    new Gauge({
      name: `${prefix}_archive_gaps`,
      help: 'Sessions not archived, by reason: excluded; held_back (exclusions could not be checked); too_large; shrunk (smaller than the archived copy); duplicate_id (two OpenClaw agents share it); unreadable.',
      labelNames: ['agent', 'reason'] as const,
      registers,
      collect() {
        this.reset();
        for (const [agent, gaps] of Object.entries(current().status.gaps))
          for (const reason of GAP_REASONS)
            this.set({ agent, reason }, gaps?.[reason] ?? 0);
      },
    });
    this.sessions = new Counter({
      name: `${prefix}_archive_sessions_total`,
      help: 'Sessions the archiver uploaded or failed to upload.',
      labelNames: ['agent', 'outcome'] as const,
      registers,
    });
  }

  /** Takes the status record the archiver process printed. */
  report(record: Record<string, unknown>): void {
    const { state, waitingSince, gaps, lastSuccessAt } = record;
    if (state !== 'running' && state !== 'failed') return;
    this.state = state;
    this.status = {
      waitingSince: asRecord(waitingSince) ?? {},
      gaps: (asRecord(gaps) ?? {}) as ArchiveStatus['gaps'],
      ...(typeof lastSuccessAt === 'number' && { lastSuccessAt }),
    };
    for (const agent of Object.keys(this.status.waitingSince))
      for (const outcome of ['uploaded', 'failed'])
        this.sessions.inc({ agent, outcome }, 0);
  }

  count({ agent, outcome }: Record<string, unknown>): void {
    if (
      isSessionAgent(agent) &&
      (outcome === 'uploaded' || outcome === 'failed')
    )
      this.sessions.inc({ agent, outcome });
  }

  clear(): void {
    this.status = { waitingSince: {}, gaps: {} };
  }
}
