'use client';

import { elideTranscriptTimeline } from '@agent-lcars/telemetry';
import { Button, Group, Stack, Text } from '@mantine/core';
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';

import { OpsPanel } from '../../ops-primitives';
import {
  type Archive,
  locateTurn,
  PageFailure,
  parseTurnLink,
  readArchive,
  type TurnSelection,
} from './archive-pages';
import { SessionTimeline } from './session-timeline';
import {
  downloadAtif,
  exportAtif,
  loadedEvents,
  type TimelineEntry,
} from './timeline-tools';

export interface PaginatedTranscriptViewProps {
  sessionId: string;
  snapshotId?: string;
  agent?: string;
  initialEvents: TimelineEntry[];
  initialNextCursor?: string;
  initialWarning?: string;
}

const ArchiveTimeline = memo(SessionTimeline);

type Action = 'more' | 'search' | 'export' | 'turn';
const missingTurn = 'This message is unavailable in the current archive.';

export function PaginatedTranscriptView({
  sessionId,
  snapshotId,
  agent,
  initialEvents,
  initialNextCursor,
  initialWarning,
}: PaginatedTranscriptViewProps) {
  const [hydrated, setHydrated] = useState(false);
  const [archive, setArchive] = useState<Archive>({
    events: initialEvents,
    next: initialNextCursor,
    warning: initialWarning,
  });
  const [failure, setFailure] = useState<PageFailure>();
  const [progress, setProgress] = useState<number>();
  const [notice, setNotice] = useState<string>();
  const [turn, setTurn] = useState<TurnSelection>();
  const active = useRef<
    { controller: AbortController; action: Action } | undefined
  >(undefined);
  const input = useRef<HTMLInputElement>(null);
  const loading = progress !== undefined;
  const stopped = failure?.status === 409 || failure?.status === 410;

  const cancel = useCallback(() => {
    active.current?.controller.abort();
    active.current = undefined;
    setProgress(undefined);
  }, []);

  const clearTurn = useCallback(() => {
    // Keep explicit exports and full searches running when filters change.
    if (active.current?.action === 'turn') cancel();
    setNotice((current) => (current === missingTurn ? undefined : current));
    setTurn(undefined);
    if (window.location.hash.startsWith('#turn=')) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      );
    }
  }, [cancel]);

  async function load(action: Action, hash = '') {
    if (active.current || stopped) return;
    const fromEnd = parseTurnLink(hash, snapshotId);
    if (action === 'turn' && !fromEnd) {
      setNotice(missingTurn);
      return;
    }
    const controller = new AbortController();
    active.current = { controller, action };
    const { signal } = controller;
    setProgress(0);
    setNotice(undefined);
    try {
      if (action === 'turn' && snapshotId && fromEnd) {
        const match = await locateTurn(
          sessionId,
          archive,
          snapshotId,
          hash,
          fromEnd,
          signal,
        );
        if (signal.aborted) return;
        setTurn(match);
        if (!match) setNotice(missingTurn);
        return;
      }
      if (turn) clearTurn();
      const result = await readArchive(
        sessionId,
        archive,
        signal,
        action === 'more' ? undefined : setProgress,
      );
      if (signal.aborted) return;
      const all = loadedEvents(result.events);
      setArchive(
        result.next
          ? result
          : { ...result, events: elideTranscriptTimeline(all) },
      );
      setFailure(undefined);
      if (action === 'search') input.current?.focus();
      if (action === 'export') {
        if (result.warning || !all.length) {
          setNotice(
            'Full export unavailable. Review the transcript warning or export the loaded events.',
          );
        } else {
          downloadAtif(exportAtif(all, agent ?? 'unknown', sessionId, false));
        }
      }
    } catch (error) {
      if (!signal.aborted)
        setFailure(
          error instanceof PageFailure
            ? error
            : new PageFailure(
                'Failed to load more transcript events. Try again.',
                0,
              ),
        );
    } finally {
      if (active.current?.controller === controller) {
        active.current = undefined;
        setProgress(undefined);
      }
    }
  }
  const navigate = useEffectEvent(() => {
    cancel();
    setTurn(undefined);
    setNotice(undefined);
    if (window.location.hash.startsWith('#turn='))
      void load('turn', window.location.hash);
  });
  useEffect(() => {
    setHydrated(true);
    const onHash = () => navigate();
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => {
      active.current?.controller.abort();
      active.current = undefined;
      window.removeEventListener('hashchange', onHash);
    };
  }, []);
  const windowed = turn?.context;
  const more = !!archive.next && !stopped;
  return (
    <OpsPanel
      title="Transcript"
      count={
        windowed
          ? 'Context'
          : archive.next
            ? `${archive.events.length}+`
            : loadedEvents(archive.events).length
      }
    >
      <Stack gap="sm">
        {more && (
          <Group gap="xs">
            {loading ? (
              <>
                <Text size="sm" role="status">
                  {progress === 0
                    ? 'Reading transcript…'
                    : `Reading archive… ${progress} additional pages loaded`}
                </Text>
                <Button
                  size="xs"
                  variant="default"
                  onClick={() =>
                    active.current?.action === 'turn' ? clearTurn() : cancel()
                  }
                >
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="xs"
                  variant="default"
                  disabled={!hydrated}
                  onClick={() => void load('search')}
                >
                  Search full archive
                </Button>
                <Button
                  size="xs"
                  variant="default"
                  disabled={!hydrated || !!archive.warning}
                  onClick={() => void load('export')}
                >
                  Export full ATIF
                </Button>
              </>
            )}
          </Group>
        )}
        {notice && (
          <Text role="status" size="sm">
            {notice}
          </Text>
        )}
        <ArchiveTimeline
          events={windowed?.events ?? archive.events}
          agent={agent}
          sessionId={sessionId}
          partial={!!failure}
          warning={failure?.message ?? windowed?.warning ?? archive.warning}
          hasMore={!!archive.next}
          searchRef={input}
          linkedTurn={turn?.event}
          linkedWindow={!!windowed}
          onClearTurn={clearTurn}
        />
        {more && !windowed && (
          <Group justify="flex-start">
            <Button
              variant="default"
              size="sm"
              disabled={!hydrated || loading}
              onClick={() => void load('more')}
              data-testid="transcript-load-more"
              style={{ minHeight: 44 }}
            >
              Load more transcript
            </Button>
          </Group>
        )}
        {failure?.status === 409 && (
          <Group justify="flex-start">
            <Button
              variant="default"
              size="sm"
              onClick={() => window.location.reload()}
              data-testid="transcript-reload"
              style={{ minHeight: 44 }}
            >
              Reload transcript
            </Button>
          </Group>
        )}
      </Stack>
    </OpsPanel>
  );
}
