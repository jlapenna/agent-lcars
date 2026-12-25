import { formatHandoffAnchor, type HandoffRecord } from '@agent-lcars/work';
import { Stack, Text } from '@mantine/core';
import Link from 'next/link';

import { itemHref } from '../../lib/item-href';
import { Eyebrow } from '../eyebrow';
import { formatRelativeTime } from '../format';

/**
 * The Work a local session took over or handed to the fleet, newest first
 * (docs/console-information-architecture.md, "Local and fleet handoff").
 * Each record is the newest word on its anchor; nothing here changes one.
 */
export function SessionHandoffs({ handoffs }: { handoffs: HandoffRecord[] }) {
  if (handoffs.length === 0) return null;
  return (
    <Stack gap={4} data-testid="session-handoffs">
      <Eyebrow>Handoffs</Eyebrow>
      {handoffs.map((handoff) => {
        const anchor = formatHandoffAnchor(handoff.anchor);
        return (
          <Text key={anchor} size="sm" style={{ overflowWrap: 'anywhere' }}>
            {handoff.to === 'session' ? 'Took over ' : 'Handed to the fleet: '}
            <Link
              href={itemHref(
                handoff.anchor.kind === 'work'
                  ? { workId: handoff.anchor.id }
                  : { repo: handoff.anchor.repo, issue: handoff.anchor.issue },
              )}
              prefetch={false}
            >
              {anchor}
            </Link>
            {handoff.branch && ` · branch ${handoff.branch}`}
            {` · ${formatRelativeTime(handoff.at)}`}
          </Text>
        );
      })}
    </Stack>
  );
}
