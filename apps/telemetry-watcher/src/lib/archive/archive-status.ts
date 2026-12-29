import type { SessionAgent } from '@agent-lcars/telemetry';

import type { GapReason } from './ledger';

/** Printed by the archiver process for the events agent: after each pass, and
 * for each session. */
export const ARCHIVE_STATUS_MSG = 'session archiver status';
export const ARCHIVE_SESSION_MSG = 'session archive';

export interface ArchiveStatus {
  state: 'running' | 'failed';
  /** Unix milliseconds of the oldest change due, by enabled agent; 0 when
   * none is. */
  waitingSince: Partial<Record<SessionAgent, number>>;
  gaps: Partial<Record<SessionAgent, Partial<Record<GapReason, number>>>>;
  lastSuccessAt?: number;
}
