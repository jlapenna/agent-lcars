import { Group } from '@mantine/core';

import { consoleRepositoryUrl } from '../lib/deployment';
import type { QuickTaskSourceIdentity } from '../lib/quick-task-evidence';
import type { WatchedRepo } from '../lib/watched-repo';
import type { NavKey } from './console-navigation';
import { QueueUtilityMenu } from './queue-utility-menu';
import { QuickTaskButton } from './quick-task-button';
import { RefreshButton } from './refresh-button';
import { SignOutButton } from './sign-out-button';

/**
 * The compact command cluster that accompanies the shared page header.
 *
 * It centralizes the utility hierarchy (create, refresh, then secondary
 * actions) while allowing each route to supply its precise repository scope,
 * authoritative-queue refresh policy, source evidence, and mobile navigation
 * links. Every page that renders the shared header feeds its utilities
 * through this cluster, so the three-dots menu is the one constant control in
 * the header's top-right slot on every destination and drill-down, at every
 * breakpoint.
 */
export function ConsoleCommandUtilities({
  watchedRepos,
  initialRepoKey,
  sourceIdentities,
  refreshesAuthoritativeQueue = false,
  includeNavigation = false,
  includeQuickTask = true,
  quickTaskOpensInWorkspace = false,
  current,
  navigationHrefs,
}: {
  watchedRepos: WatchedRepo[];
  initialRepoKey?: string;
  sourceIdentities?: QuickTaskSourceIdentity[];
  refreshesAuthoritativeQueue?: boolean;
  includeNavigation?: boolean;
  /** Native creation requires a work.operator grant (console-page.tsx). */
  includeQuickTask?: boolean;
  quickTaskOpensInWorkspace?: boolean;
  current?: NavKey;
  navigationHrefs?: Partial<Record<NavKey, string>>;
}) {
  return (
    <Group gap={4} wrap="nowrap">
      {includeQuickTask && (
        <QuickTaskButton
          watchedRepos={watchedRepos}
          initialRepoKey={initialRepoKey}
          sourceIdentities={sourceIdentities}
          size="compact-xs"
          openInWorkspace={quickTaskOpensInWorkspace}
          className="console-header-new-work"
        />
      )}
      <RefreshButton
        compact
        refreshesAuthoritativeQueue={refreshesAuthoritativeQueue}
      />
      <QueueUtilityMenu
        repositoryUrl={consoleRepositoryUrl()}
        includeNavigation={includeNavigation}
        current={current}
        navigationHrefs={navigationHrefs}
        signOutControl={<SignOutButton />}
        newWork={
          includeNavigation && includeQuickTask
            ? {
                watchedRepos,
                initialRepoKey,
                sourceIdentities,
                openInWorkspace: quickTaskOpensInWorkspace,
              }
            : undefined
        }
      />
    </Group>
  );
}
