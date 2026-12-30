'use client';

import { Text } from '@mantine/core';
import { useEffect, useState } from 'react';

import { requestTranscriptAction } from './transcript-request-action';

const ANSWER_MS = 60_000;

/** Asks a local session's host for its latest transcript when the page is
 * opened, never on a refresh: an open page would otherwise have a busy session
 * uploaded again and again. */
export function TranscriptRequest({
  sessionId,
  wanted,
  uploadedAt,
}: {
  sessionId: string;
  /** Whether the page shows the archived copy. Only its value on opening counts. */
  wanted: boolean;
  /** The present copy's time. It changes when a new one arrives. */
  uploadedAt?: string;
}) {
  const [asked, setAsked] = useState<{ host: string; late?: boolean }>();
  const [openedWith] = useState(uploadedAt);
  const [ask] = useState(wanted);
  useEffect(() => {
    if (!ask) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    void requestTranscriptAction(sessionId).then(
      (host) => {
        if (closed || !host) return;
        setAsked({ host });
        timer = setTimeout(() => setAsked({ host, late: true }), ANSWER_MS);
      },
      () => undefined,
    );
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [ask, sessionId]);
  if (!asked || uploadedAt !== openedWith || (asked.late && !uploadedAt))
    return null;
  return (
    <Text size="sm" c="dimmed" role="status" data-testid="transcript-request">
      {asked.late
        ? `${asked.host} has not sent a newer transcript. This copy may be out of date.`
        : `Asked ${asked.host} for the latest transcript.`}
    </Text>
  );
}
