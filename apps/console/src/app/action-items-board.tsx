import { Badge, Group, Stack } from '@mantine/core';

import { repoKey } from '../lib/watched-repo';
import { RepoBadge } from './agent-activity-panel';
import type { BoardCard } from './board-card';
import { BridgePaneLink } from './bridge-pane-link';
import {
  bridgeSelectionHref,
  type BridgeView,
  itemKey,
} from './bridge-selection';
import { OpsPanel } from './ops-primitives';

export type { BoardCard } from './board-card';

/**
 * One Bridge section of idle GitHub items parked on a wait. Every row gets
 * the same shape - kind, repo, a selectable title, and one direct link -
 * so "Post-Deploy Actions" and "Blocked" cannot drift into two designs for
 * the same kind of row.
 */
function IdleItemsSection({
  cards,
  title,
  description,
  className,
  testId,
  rowTestIdPrefix,
  repoFilterKey,
  stoppedCursor,
  view,
}: {
  cards: BoardCard[];
  title: string;
  description: string;
  className: string;
  testId: string;
  rowTestIdPrefix: string;
  repoFilterKey?: string;
  stoppedCursor?: string;
  view?: BridgeView;
}) {
  if (cards.length === 0) return null;

  return (
    <OpsPanel
      title={title}
      count={cards.length}
      meta={description}
      className={`operations-panel ${className}`}
      data-testid={testId}
    >
      <Stack gap={0}>
        {cards.map(({ item }) => (
          <div
            className="operations-row"
            key={`${repoKey(item.repo)}-${item.kind}-${item.number}`}
            data-testid={`${rowTestIdPrefix}-${item.number}`}
          >
            <Stack gap={6} style={{ minWidth: 0 }}>
              <Group gap="xs" wrap="wrap">
                <Badge
                  variant="outline"
                  color="gray"
                  size="xs"
                  style={{ flexShrink: 0 }}
                >
                  {item.kind === 'pr' ? 'PR' : 'Issue'}
                </Badge>
                <RepoBadge repo={item.repo} />
              </Group>
              <BridgePaneLink
                mobileHref={item.url}
                paneHref={bridgeSelectionHref(
                  itemKey(item),
                  repoFilterKey,
                  stoppedCursor,
                  view,
                )}
                target="_blank"
                rel="noreferrer"
                size="sm"
                fw={600}
                c="inherit"
                td="none"
                className="bridge-row-select operations-item-title"
              >
                #{item.number} {item.title}
              </BridgePaneLink>
            </Stack>
            <BridgePaneLink
              mobileHref={item.url}
              paneHref={bridgeSelectionHref(
                itemKey(item),
                repoFilterKey,
                stoppedCursor,
                view,
              )}
              target="_blank"
              rel="noreferrer"
              size="sm"
              className="operations-primary-action"
            >
              Open {item.kind === 'pr' ? 'PR' : 'issue'} ↗
            </BridgePaneLink>
          </div>
        ))}
      </Stack>
    </OpsPanel>
  );
}

/**
 * The Bridge's wait sections. Named distinctly from the native Work
 * orchestrator's "Stopped work" (see `ParkedWorkPanel`) - a GitHub item idle
 * only because it's waiting on the next deploy, or on an external
 * dependency, is not the same state as an agent explicitly parking itself
 * needing a human, and reusing that label for both made the Bridge look like
 * it was reporting the same parked work twice (#1677).
 *
 * "Blocked" is `status:blocked`, which the label contract keeps distinct from
 * `status:needs-human`: nobody has a decision to make, so the item is not in
 * the Inbox, but it is real open work the Bridge should still account for
 * rather than leaving it to look like a stale fleet claim.
 */
export function BridgeSections({
  waitingOnDeploy,
  blocked = [],
  repoFilterKey,
  stoppedCursor,
  view,
}: {
  waitingOnDeploy: BoardCard[];
  blocked?: BoardCard[];
  repoFilterKey?: string;
  stoppedCursor?: string;
  view?: BridgeView;
}) {
  return (
    <>
      <IdleItemsSection
        cards={waitingOnDeploy}
        title="Post-Deploy Actions"
        description="Post-deploy verification and follow-up work awaiting action after deployment."
        className="waiting-on-deploy"
        testId="waiting-on-deploy"
        rowTestIdPrefix="deploy-wait-item"
        repoFilterKey={repoFilterKey}
        stoppedCursor={stoppedCursor}
        view={view}
      />
      <IdleItemsSection
        cards={blocked}
        title="Blocked"
        description="Waiting on an external dependency or prerequisite; nothing to decide yet."
        className="blocked-work"
        testId="blocked-work"
        rowTestIdPrefix="blocked-item"
        repoFilterKey={repoFilterKey}
        stoppedCursor={stoppedCursor}
        view={view}
      />
    </>
  );
}
