'use client';

import { Text } from '@mantine/core';
import { useEffect, useState } from 'react';

import type { LiveWindow } from '../../../lib/session-detail';
import { OpsPanel } from '../../ops-primitives';
import { refreshDashboard } from '../../refresh-action';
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
  const [expired, setExpired] = useState('');
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setExpired(window.expiresAt);
        void refreshDashboard('/sessions/' + sessionId).catch(() => undefined);
      },
      Math.max(0, Date.parse(window.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [sessionId, window.expiresAt]);
  return (
    <OpsPanel title="Live transcript">
      {expired === window.expiresAt ? (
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
