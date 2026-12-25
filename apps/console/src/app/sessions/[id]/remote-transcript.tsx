'use client';

import { Text } from '@mantine/core';

import type { LiveWindow } from '../../../lib/session-detail';
import { OpsPanel } from '../../ops-primitives';
import { refreshDashboard } from '../../refresh-action';
import { useLiveExpired } from './live-expiry';
import { SessionTimeline } from './session-timeline';

export function RemoteTranscript({
  window,
  agent,
  sessionId,
}: {
  window: LiveWindow;
  agent: string;
  sessionId: string;
}) {
  const expired = useLiveExpired(window.expiresAt, () => {
    void refreshDashboard('/sessions/' + sessionId).catch(() => undefined);
  });
  return (
    <OpsPanel title="Live transcript">
      {expired ? (
        <Text size="sm">Live sharing expired.</Text>
      ) : (
        <SessionTimeline
          events={window.events}
          agent={agent}
          sessionId={sessionId}
          live
          partial={window.truncated}
          warning={window.warning}
        />
      )}
    </OpsPanel>
  );
}
