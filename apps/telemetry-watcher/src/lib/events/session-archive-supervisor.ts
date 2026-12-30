import type { ArchiveRequest } from '@agent-lcars/work';

import {
  ARCHIVE_SESSION_MSG,
  ARCHIVE_STATUS_MSG,
} from '../archive/archive-status';
import {
  type ChildAgent,
  ChildSupervisor,
  logChildRecord,
} from './child-supervisor';
import type { DeliveryLog } from './delivery-agent';
import type { DeliveryMetrics } from './metrics';

export interface SessionArchiveSupervisorDeps {
  /** `off` without both keys, `dry_run` while no agent here may upload. */
  readonly mode: () => 'off' | 'dry_run' | 'upload';
  readonly start: () => ChildAgent;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
}

/** Runs the session archiver on a host that may upload. */
export class SessionArchiveSupervisor extends ChildSupervisor {
  constructor({
    mode,
    start,
    metrics,
    log,
    now,
  }: SessionArchiveSupervisorDeps) {
    const { archive } = metrics;
    super({
      wanted: () => mode() === 'upload',
      start,
      now,
      log,
      stoppedMsg: 'session archiver stopped; restarting',
      onState: (state) => {
        // A restart has not worked until a pass has: its status says so.
        if (state === 'running' && archive.state === 'failed') return;
        archive.state = state === 'off' ? idle(mode()) : state;
        if (state === 'off') archive.clear();
      },
      onRecord: (record, msg) => {
        if (msg === ARCHIVE_STATUS_MSG) archive.report(record);
        else {
          if (msg === ARCHIVE_SESSION_MSG) archive.count(record);
          logChildRecord(log, record, msg);
        }
      },
    });
  }

  /** Asks for one session now. False when no archiver runs. */
  request(request: ArchiveRequest): boolean {
    return this.send(JSON.stringify(request));
  }
}

const idle = (mode: ReturnType<SessionArchiveSupervisorDeps['mode']>) =>
  mode === 'dry_run' ? 'dry_run' : 'off';
