import { Stack } from '@mantine/core';

import { repoKey } from '../lib/watched-repo';
import type { BoardCard } from './board-card';
import {
  bridgeSelectionHref,
  type BridgeView,
  itemKey,
} from './bridge-selection';
import { ItemRow } from './item-row';
import { OpsPanel } from './ops-primitives';

export type { BoardCard } from './board-card';

/**
 * One Bridge section of idle GitHub items parked on a wait. Every row is
 * `ItemRow`'s `waiting` card, so "Post-Deploy Actions" and "Blocked" cannot
 * drift into two designs for the same kind of row.
 */
function IdleItemsSection({
  cards,
  title,
  description,
  className,
  testId,
  wait,
  repoFilterKey,
  view,
}: {
  cards: BoardCard[];
  title: string;
  description: string;
  className: string;
  testId: string;
  wait: 'deploy' | 'blocked';
  repoFilterKey?: string;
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
          <ItemRow
            key={`${repoKey(item.repo)}-${item.kind}-${item.number}`}
            form="card"
            waiting={item}
            wait={wait}
            selectHref={bridgeSelectionHref(itemKey(item), repoFilterKey, view)}
          />
        ))}
      </Stack>
    </OpsPanel>
  );
}

/**
 * The Bridge's wait sections. Named distinctly from the native Work
 * orchestrator's "Stopped work" (`ParkedWorkPanel`, on the Bridge and Work) - a GitHub item idle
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
  view,
}: {
  waitingOnDeploy: BoardCard[];
  blocked?: BoardCard[];
  repoFilterKey?: string;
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
        wait="deploy"
        repoFilterKey={repoFilterKey}
        view={view}
      />
      <IdleItemsSection
        cards={blocked}
        title="Blocked"
        description="Waiting on an external dependency or prerequisite; nothing to decide yet."
        className="blocked-work"
        testId="blocked-work"
        wait="blocked"
        repoFilterKey={repoFilterKey}
        view={view}
      />
    </>
  );
}
