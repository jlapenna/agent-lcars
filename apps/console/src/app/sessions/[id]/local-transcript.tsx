'use client';

import type { SessionAgent } from '@agent-lcars/telemetry';
import {
  isRenderableTranscriptAgent,
  parseTranscriptTimeline,
} from '@agent-lcars/telemetry';
import { Button, Group, Stack, Text } from '@mantine/core';
import { type ReactNode, useEffect, useState } from 'react';

import { OpsPanel } from '../../ops-primitives';
import { SessionTimeline } from './session-timeline';

type PickFile = () => Promise<FileSystemFileHandle[]>;
function picker() {
  return (window as Window & { showOpenFilePicker?: PickFile })
    .showOpenFilePicker;
}

const WINDOW_BYTES = 2 * 1024 * 1024;

/** Never upload a selected file. Bound the amount a growing log can make
 * the browser reparse, and discard a partial first record at the cut. */
export async function readLocalTranscript(file: File, agent: SessionAgent) {
  const cut = Math.max(0, file.size - WINDOW_BYTES);
  if (cut && agent === 'opencode')
    throw new Error('OpenCode needs a complete export of at most 2 MiB.');
  let raw = await file.slice(Math.max(0, cut - 1)).text();
  if (cut) {
    const end = raw.indexOf('\n');
    if (end < 0) throw new Error('No complete record in the last 2 MiB.');
    raw = raw.slice(end + 1);
  }
  if (agent !== 'opencode' && !raw.endsWith('\n')) {
    const last = raw.lastIndexOf('\n') + 1;
    try {
      JSON.parse(raw.slice(last));
    } catch {
      raw = raw.slice(0, last);
    }
  }
  const parsed = parseTranscriptTimeline(raw, agent);
  const warning = [
    cut ? 'Showing the last 2 MiB.' : '',
    parsed.events.length > 250 ? 'Showing the latest 250 events.' : '',
    parsed.hadUnparseableLines ? 'Some records could not be read.' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const skipped = Math.max(0, parsed.events.length - 250);
  return {
    events: parsed.events.slice(skipped),
    warning,
    windowStart: cut + '-' + skipped,
  };
}

function FollowFile({
  handle,
  agent,
  stop,
}: {
  handle: FileSystemFileHandle;
  agent: SessionAgent;
  stop: () => void;
}) {
  const [snapshot, setSnapshot] =
    useState<Awaited<ReturnType<typeof readLocalTranscript>>>();
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    let timer: number;
    let previous = '';
    let size = -1;
    let generation = 0;
    async function read() {
      try {
        const file = await handle.getFile();
        const revision = file.lastModified + '-' + file.size;
        if (revision !== previous) {
          const next = await readLocalTranscript(file, agent);
          if (disposed) return;
          if (file.size <= size) generation++;
          size = file.size;
          setSnapshot({
            ...next,
            windowStart: generation + '-' + next.windowStart,
          });
          previous = revision;
        }
        if (!disposed) setError('');
      } catch (reason) {
        if (disposed) return;
        setError(
          reason instanceof Error && reason.name === 'Error'
            ? reason.message
            : 'Cannot read the selected file. Stop and select it again.',
        );
        if (
          reason instanceof DOMException &&
          ['NotAllowedError', 'NotFoundError'].includes(reason.name)
        )
          return;
      }
      if (!disposed) timer = window.setTimeout(() => void read(), 2000);
    }
    void read();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [agent, handle]);
  return (
    <OpsPanel title="Local transcript">
      <Stack gap="xs">
        <Group>
          <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
            {handle.name} · {agent} · Local only
          </Text>
          <Button variant="default" onClick={stop}>
            Stop following
          </Button>
        </Group>
        {error && (
          <Text role="alert" c="orange">
            {error}
          </Text>
        )}
        {snapshot && (
          <SessionTimeline
            windowStart={snapshot.windowStart}
            events={snapshot.events}
            agent={agent}
            live
            partial={Boolean(snapshot.warning)}
            warning={snapshot.warning}
          />
        )}
      </Stack>
    </OpsPanel>
  );
}

export function LocalTranscript({
  agent,
  children,
}: {
  agent: SessionAgent;
  children: ReactNode;
}) {
  const [supported, setSupported] = useState(false);
  const [handle, setHandle] = useState<FileSystemFileHandle>();
  const [failed, setFailed] = useState(false);
  useEffect(() => setSupported(Boolean(picker())), []);
  // A turn link (Latest, the Inbox) names a place in the archive, and the
  // archive's own listener is unmounted while a local file is followed.
  // Return to the archive, which reads the link as it mounts.
  useEffect(() => {
    if (!handle) return;
    const onHash = () => {
      if (window.location.hash.startsWith('#turn=')) setHandle(undefined);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [handle]);
  if (handle)
    return (
      <FollowFile
        handle={handle}
        agent={agent}
        stop={() => setHandle(undefined)}
      />
    );
  async function choose() {
    setFailed(false);
    try {
      const open = picker();
      if (!open) return;
      const [file] = await open.call(window);
      setHandle(file);
      // The archive that showed a selected turn is gone. Drop the turn from
      // the address, so that opening the same link again is a change the
      // listener above hears.
      if (window.location.hash.startsWith('#turn='))
        window.history.replaceState(
          window.history.state,
          '',
          window.location.pathname + window.location.search,
        );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError'))
        setFailed(true);
    }
  }
  return (
    <>
      {children}
      {supported && isRenderableTranscriptAgent(agent) && (
        <Group mt="md">
          <Button variant="default" onClick={() => void choose()}>
            Follow local file
          </Button>
          <Text size="xs" c="dimmed">
            View{' '}
            {agent === 'opencode' ? 'an OpenCode JSON export' : 'a JSONL log'}{' '}
            in this tab. Nothing is uploaded.
          </Text>
          {failed && <Text role="alert">Could not open the file.</Text>}
        </Group>
      )}
    </>
  );
}
