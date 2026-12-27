import type {
  SessionBlock,
  SessionBlockReason,
  SessionLiveness,
  SessionStopFailure,
} from '@agent-lcars/telemetry';

import { SESSION_LIVENESS_TONE, StateMark } from './ops-primitives';

const BLOCKED_LABELS: Record<SessionBlockReason, string> = {
  permission: 'needs approval',
  question: 'needs answer',
  auth: 'needs sign-in',
  unknown: 'blocked',
};

export interface SessionState {
  liveness: SessionLiveness;
  blocked?: SessionBlock;
  stopFailure?: SessionStopFailure;
}

export function sessionLivenessLabel({
  liveness,
  blocked,
}: Pick<SessionState, 'liveness' | 'blocked'>): string {
  return liveness === 'blocked'
    ? BLOCKED_LABELS[blocked?.reason ?? 'unknown']
    : liveness;
}

/** A session's liveness, named for what a blocked one needs, and beside it
 * whether its last turn failed. */
export function SessionLivenessMark({
  session,
  testId,
}: {
  session: SessionState;
  testId: string;
}) {
  const { liveness, stopFailure } = session;
  return (
    <span className="session-liveness">
      <StateMark tone={SESSION_LIVENESS_TONE[liveness]} data-testid={testId}>
        {sessionLivenessLabel(session)}
      </StateMark>
      {stopFailure && (
        <StateMark tone="fail" data-testid={`${testId}-stop-failure`}>
          turn failed
          {stopFailure.reason !== 'unknown' &&
            `: ${stopFailure.reason.replaceAll('_', ' ')}`}
        </StateMark>
      )}
    </span>
  );
}
