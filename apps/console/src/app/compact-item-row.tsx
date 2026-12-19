import { Anchor, Badge, Group, Stack, Text } from '@mantine/core';

import type { ActionItem } from '../lib/action-items';
import { itemHref } from '../lib/item-href';
import { repoKey } from '../lib/watched-repo';
import { RepoBadge } from './agent-activity-panel';

/**
 * A two-line row for items that need no decision from the maintainer right
 * now (handed back, waiting on deploy, everything else). Deliberately has
 * no action buttons beyond what the caller passes in `action` - full-weight
 * controls on non-actionable rows made everything look equally urgent. The
 * second line always renders (`hint` is required) so every row carries at
 * least two lines of information, same as the fuller rows elsewhere on the
 * board (#169) - it folds in author/labels when the item has them, rather
 * than leaving that second line as filler.
 */
export function CompactItemRow({
  item,
  hint,
  action,
}: {
  item: ActionItem;
  /** One dimmed clause of context, e.g. "updated 2 hours ago" - a node so
   * callers can embed a ticking `RelativeTime`. */
  hint: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <Stack gap={4} data-testid={`compact-item-${item.number}`}>
      <Group gap="xs" wrap="wrap" align="center">
        <ItemKindBadge kind={item.kind} />
        <RepoBadge repo={item.repo} />
      </Group>
      <Anchor
        href={itemHref({ repo: repoKey(item.repo), issue: item.number })}
        size="sm"
        fw={600}
        c="inherit"
        className="operations-item-title"
        style={{ minWidth: 0 }}
      >
        #{item.number} {item.title}
      </Anchor>
      <Group gap="xs" wrap="wrap" align="center">
        <Text size="xs" c="dimmed" style={{ minWidth: 0, flex: '1 1 12rem' }}>
          {hint}
          {item.author && ` · by ${item.author}`}
          {item.labels.length > 0 && ` · ${item.labels.join(', ')}`}
        </Text>
        <Anchor
          href={item.url}
          target="_blank"
          rel="noreferrer"
          size="xs"
          miw={44}
          style={{ flexShrink: 0 }}
        >
          GitHub ↗
        </Anchor>
        {action}
      </Group>
    </Stack>
  );
}

/**
 * Shared item-kind badge for compact operational rows. Its filled, small
 * treatment matches the live/queued badges in Active dispatches, so stale-claim
 * rows do not introduce a competing badge vocabulary.
 */
export function ItemKindBadge({ kind }: { kind: ActionItem['kind'] }) {
  return (
    <Badge variant="filled" color="gray" size="sm" style={{ flexShrink: 0 }}>
      {kind === 'pr' ? 'PR' : 'Issue'}
    </Badge>
  );
}
