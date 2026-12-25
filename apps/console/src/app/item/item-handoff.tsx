import { formatHandoffAnchor, type HandoffView } from '@agent-lcars/work';
import { Code, Group, Stack, Text } from '@mantine/core';
import Link from 'next/link';

import { formatRelativeTime } from '../format';
import { TakeoverCommand } from '../takeover-command';

/**
 * Which side holds a Work item (docs/console-information-architecture.md,
 * "Local and fleet handoff"): its handoff record, and the command that
 * continues the item in a local session while no run is working it. The
 * Console writes no record; a handoff is made from the session it speaks
 * for.
 */
export function ItemHandoff({
  handoff,
  takeover,
  canViewSessions,
}: {
  handoff?: HandoffView;
  /** The anchor as `lcars work takeover` takes it; absent while a run is
   * working the item or before Console has admitted it. */
  takeover?: string;
  /** Session pages are admin only; others read the title without a link. */
  canViewSessions: boolean;
}) {
  if (handoff === undefined && takeover === undefined) return null;
  const session = handoff && (handoff.title ?? handoff.sessionId);
  return (
    <Stack gap={6} data-testid="item-handoff">
      {handoff && (
        <Text size="sm" data-testid="item-handoff-record">
          {handoff.to === 'session'
            ? 'Taken over by '
            : 'Handed to the fleet by '}
          {canViewSessions ? (
            <Link
              href={`/sessions/${encodeURIComponent(handoff.sessionId)}`}
              prefetch={false}
            >
              {session}
            </Link>
          ) : (
            session
          )}
          {handoff.host && ` on ${handoff.host}`}
          {` · ${formatRelativeTime(handoff.at)}`}
          {!handoff.standing && (
            <Text span c="dimmed">
              {' '}
              · that session has ended and no longer holds this work
            </Text>
          )}
        </Text>
      )}
      {takeover && (
        <Group gap="xs" wrap="wrap" data-testid="item-handoff-takeover">
          <Text size="sm" c="dimmed">
            Continue it in a local session:
          </Text>
          <Code style={{ overflowWrap: 'anywhere' }}>
            lcars work takeover {takeover}
          </Code>
          <TakeoverCommand command={`lcars work takeover ${takeover}`} />
        </Group>
      )}
    </Stack>
  );
}

/** The takeover command's anchor for an item no run is working. */
export function takeoverAnchor(
  anchor: Parameters<typeof formatHandoffAnchor>[0],
  state: string | undefined,
): string | undefined {
  return state === undefined || state === 'running'
    ? undefined
    : formatHandoffAnchor(anchor);
}
