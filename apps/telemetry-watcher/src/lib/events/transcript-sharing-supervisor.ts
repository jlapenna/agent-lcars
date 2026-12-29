import { SHARER_SNAPSHOT_MSG, SHARER_STATUS_MSG } from '../transcript-sharer';
import {
  type ChildAgent,
  ChildSupervisor,
  logChildRecord,
} from './child-supervisor';
import type { DeliveryLog } from './delivery-agent';
import type { DeliveryMetrics } from './metrics';

export interface TranscriptSharingSupervisorDeps {
  /** Whether the operator's standing consent file grants consent now. */
  readonly consentStands: () => boolean;
  /** It removes its live windows before it stops. */
  readonly start: () => ChildAgent;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/** Runs the transcript sharer while the operator's standing consent is in
 * force. */
export class TranscriptSharingSupervisor extends ChildSupervisor {
  constructor({
    consentStands,
    start,
    metrics,
    log,
    now,
  }: TranscriptSharingSupervisorDeps) {
    super({
      wanted: consentStands,
      start,
      now,
      log,
      stoppedMsg: 'transcript sharer stopped; restarting',
      onState: (state) => {
        metrics.transcriptSharing = state;
      },
      onExit: () => {
        metrics.transcriptSharingSessions = { following: 0, retrying: 0 };
      },
      onRecord: (record, msg) => {
        if (msg === SHARER_STATUS_MSG) {
          const { following, retrying } = record;
          if (typeof following === 'number' && typeof retrying === 'number')
            metrics.transcriptSharingSessions = { following, retrying };
          return;
        }
        if (msg === SHARER_SNAPSHOT_MSG) {
          metrics.countTranscriptSnapshot(
            record['outcome'] === 'archived' ? 'archived' : 'failed',
          );
        }
        logChildRecord(log, record, msg);
      },
    });
  }
}
