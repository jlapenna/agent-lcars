'use client';

import { ActionIcon, Anchor, Menu, useMatches } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconDotsVertical } from '@tabler/icons-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type ComponentProps,
  Fragment,
  type MouseEvent,
  type ReactNode,
  useRef,
  useTransition,
} from 'react';

import type { ActionItem } from '../lib/action-items';
import { consoleAreas, type NavKey } from './console-navigation';
import { useConsoleNavigationKeys } from './console-navigation-context';
import { useItemOverflowMenu } from './item-overflow-menu';
import { beginNavigationPending } from './navigation-progress';
import {
  QuickTaskButton,
  type QuickTaskTriggerProps,
} from './quick-task-button';

async function sharePage() {
  const permalink = window.location.href;
  try {
    await navigator.clipboard.writeText(permalink);
  } catch {
    window.prompt('Copy this page link', permalink);
    return;
  }
  notifications.show({ message: 'Page link copied' });
}

export function QueueUtilityMenu({
  signOutControl,
  repositoryUrl,
  includeNavigation = false,
  current,
  navigationHrefs,
  item,
  newWork,
}: {
  signOutControl: ReactNode;
  repositoryUrl: string;
  includeNavigation?: boolean;
  current?: NavKey;
  navigationHrefs?: Partial<Record<NavKey, string>>;
  /** When set, folds that item's `ItemOverflowMenu` actions into this same
   * dropdown instead of showing a second dots trigger next to it - a
   * compact header (e.g. the task detail page's mobile utilities) has room
   * for only one overflow icon (agent-lcars#1676). */
  item?: ActionItem;
  newWork?: Pick<
    ComponentProps<typeof QuickTaskButton>,
    'watchedRepos' | 'initialRepoKey' | 'sourceIdentities' | 'openInWorkspace'
  >;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const phone = useMatches({ base: true, sm: false });
  const itemActions = useItemOverflowMenu(item);
  const allowedKeys = useConsoleNavigationKeys();
  const groups = consoleAreas(current ?? 'work', allowedKeys);
  const navigation = includeNavigation
    ? groups
    : current
      ? groups.slice(1)
      : [];
  const router = useRouter();
  // The menu closes, and unmounts its links, as soon as one is tapped, while
  // the current page stays on screen until the next one is ready. Running
  // the navigation in a transition lets the trigger show the wait instead.
  const [navigating, startNavigation] = useTransition();
  const navigate = (href: string) => (event: MouseEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    const destination = new URL(href, window.location.href);
    if (
      destination.pathname !== window.location.pathname ||
      destination.search !== window.location.search
    ) {
      beginNavigationPending();
    }
    startNavigation(() => router.push(href));
  };

  const renderMenu = (newWorkTrigger?: QuickTaskTriggerProps) => (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon
          ref={triggerRef}
          variant="subtle"
          size={44}
          disabled={itemActions.isPending}
          loading={itemActions.isPending || navigating}
          aria-label="More console options"
          className="console-utility-trigger"
        >
          <IconDotsVertical aria-hidden="true" size={18} stroke={1.7} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown className="console-utility-menu">
        {newWorkTrigger && phone && (
          <>
            <Menu.Item
              {...newWorkTrigger}
              className="console-utility-menu__new-work"
            >
              New work
            </Menu.Item>
            <Menu.Divider className="console-utility-menu__new-work" />
          </>
        )}
        {itemActions.hasActions && (
          <>
            <Menu.Label>{`#${item?.number}`}</Menu.Label>
            {itemActions.items}
            <Menu.Divider />
          </>
        )}
        {navigation.map(({ name, pages }) => (
          <Fragment key={name}>
            <Menu.Label>{name}</Menu.Label>
            {pages.map((destination) => {
              const href =
                navigationHrefs?.[destination.key] ?? destination.href;
              return (
                <Menu.Item
                  key={destination.key}
                  component={Link}
                  href={href}
                  prefetch={false}
                  aria-current={
                    destination.key === current ? 'page' : undefined
                  }
                  onClick={navigate(href)}
                >
                  {destination.label}
                </Menu.Item>
              );
            })}
            <Menu.Divider />
          </Fragment>
        ))}
        <Menu.Item onClick={sharePage}>Share</Menu.Item>
        <Menu.Item
          component={Link}
          href="/settings"
          onClick={navigate('/settings')}
        >
          Settings
        </Menu.Item>
        <div className="console-utility-menu__control">{signOutControl}</div>
        <Anchor
          href={repositoryUrl}
          target="_blank"
          rel="noreferrer"
          size="xs"
          c="dimmed"
          className="console-utility-menu__control"
        >
          Open repository on GitHub ↗
        </Anchor>
      </Menu.Dropdown>
      {itemActions.modal}
    </Menu>
  );
  return newWork ? (
    <QuickTaskButton
      {...newWork}
      returnFocusTarget={triggerRef}
      renderTrigger={renderMenu}
    />
  ) : (
    renderMenu()
  );
}
