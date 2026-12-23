'use client';

import {
  ActionIcon,
  Button,
  Group,
  Menu,
  Modal,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { modals } from '@mantine/modals';
import { notifications } from '@mantine/notifications';
import { IconDotsVertical } from '@tabler/icons-react';
import { type FormEvent, type ReactNode, useState, useTransition } from 'react';

import type { ActionItem } from '../lib/action-items';
import { derivePrimaryAction, type Pipeline } from '../lib/primary-action';
import {
  matchingAgentPipelines,
  repoItemKey,
  supportedAgentPipelines,
} from '../lib/watched-repo';
import {
  approveAndRebase,
  assignPipeline,
  clearHumanNeeded,
  closeIssue,
  mergePr,
  rebasePr,
  updateIssueContent,
} from './actions';
import { beginOperatorReauth } from './operator-reauth';
import { showErrorToast } from './show-error-toast';
import { useResolution } from './work/triage';

/**
 * The item-specific actions (edit, close, assign, merge/rebase, mute) an
 * overflow menu offers, decoupled from the trigger button that opens them so
 * a host that already renders its own single dots trigger (`QueueUtilityMenu`
 * on the task detail header - agent-lcars#1676) can fold these `Menu.Item`s
 * into that same dropdown instead of showing a second dots icon next to it.
 * `item` is optional so a host that doesn't always have one (e.g. a page
 * shell shared with non-item routes) can call this unconditionally.
 */
export function useItemOverflowMenu(
  item: ActionItem | undefined,
  muted?: boolean,
  onToggleMute?: () => void,
): {
  hasActions: boolean;
  isPending: boolean;
  items: ReactNode;
  modal: ReactNode;
  /** The menu's own "Close issue" confirm flow, exposed so a host can
   * promote it to a visible control on a row where closing is the obvious
   * next step (`CloseIssueButton` below). Undefined when the item cannot
   * be closed from here (a PR). */
  confirmClose?: () => void;
} {
  const [isPending, startTransition] = useTransition();
  const resolve = useResolution();
  const [editOpened, setEditOpened] = useState(false);
  const [editTitle, setEditTitle] = useState(item?.title ?? '');
  const [editBody, setEditBody] = useState(item?.body ?? '');

  if (!item) {
    return { hasActions: false, isPending, items: null, modal: null };
  }

  const canEdit = item.kind === 'issue';
  const canClose = item.kind === 'issue';
  const canClearHumanNeeded = item.actionTypes.includes('needs-human');
  const canMute = Boolean(onToggleMute);
  const primaryAction = derivePrimaryAction(item);
  const reviewAction =
    primaryAction?.kind === 'approve-merge' ||
    primaryAction?.kind === 'approve-rebase'
      ? primaryAction.kind
      : undefined;
  const canReview = reviewAction !== undefined;
  // 'behind' is the MERGEABLE_WARNINGS/action-item-card.tsx state for
  // "Base branch has moved" - the one mergeable_state a maintainer can
  // resolve with a single click rather than a trip to GitHub.
  const canRebase =
    item.kind === 'pr' && item.mergeableState === 'behind' && !canReview;
  const pipelines = supportedAgentPipelines(item.repo);
  // Zero agent labels means "never assigned" - offer every pipeline. Two or
  // more is contradictory state: every "Assign to …" option would fail
  // backend-actions.ts's assignPipeline, which rejects an issue that already
  // carries an agent label, so the menu withholds assignment rather than
  // offering actions that can never succeed.
  const assignTargets =
    item.kind === 'issue' &&
    matchingAgentPipelines(item.repo, item.labels).length === 0
      ? pipelines
      : [];
  const canAssign = assignTargets.length > 0;
  if (
    !canEdit &&
    !canClose &&
    !canClearHumanNeeded &&
    !canMute &&
    !canReview &&
    !canRebase &&
    !canAssign
  )
    return { hasActions: false, isPending, items: null, modal: null };

  const handleClose = () => {
    startTransition(async () => {
      const result = await closeIssue(item.repo, item.number);
      if (!result.ok) {
        showErrorToast(result.message);
        return;
      }
      resolve(repoItemKey(item.repo, item.number));
      notifications.show({
        message: `#${item.number} closed`,
        color: 'green',
      });
    });
  };

  const openEdit = () => {
    setEditTitle(item.title);
    setEditBody(item.body ?? '');
    setEditOpened(true);
  };

  const handleEdit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = editTitle.trim();
    if (!title) return;

    startTransition(async () => {
      const result = await updateIssueContent(item.repo, item.number, {
        title,
        body: editBody,
      });
      if (!result.ok) {
        showErrorToast(result.message);
        return;
      }
      setEditOpened(false);
      notifications.show({
        message: `#${item.number} updated`,
        color: 'green',
      });
    });
  };

  const confirmClose = () =>
    modals.openConfirmModal({
      title: `Close #${item.number}?`,
      children: (
        <Text size="sm">
          This closes &ldquo;{item.title}&rdquo; on GitHub without posting a
          comment. This can&rsquo;t be undone from here.
        </Text>
      ),
      labels: { confirm: 'Close issue', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: handleClose,
    });

  const handleClearHumanNeeded = () => {
    startTransition(async () => {
      const result = await clearHumanNeeded(item.repo, item.number);
      if (!result.ok) {
        showErrorToast(result.message);
        return;
      }
      resolve(repoItemKey(item.repo, item.number));
      notifications.show({
        message: `Cleared needs-human on #${item.number}`,
        color: 'green',
      });
    });
  };

  const handleAssign = (target: Pipeline) => {
    startTransition(async () => {
      const result = await assignPipeline(item.repo, item.number, target);
      if (!result.ok) return showErrorToast(result.message);
      notifications.show({
        message: result.note ?? `#${item.number} assigned to ${target}`,
        color: result.note ? 'yellow' : 'green',
      });
    });
  };

  const handleRebase = () => {
    startTransition(async () => {
      const result = await rebasePr(item.repo, item.number);
      if (!result.ok) {
        showErrorToast(result.message);
        return;
      }
      notifications.show({
        message: `#${item.number} updated with the base branch`,
        color: 'green',
      });
    });
  };

  const handleReviewAction = () => {
    startTransition(async () => {
      const result =
        reviewAction === 'approve-rebase'
          ? await approveAndRebase(item.repo, item.number, item.headSha)
          : await mergePr(item.repo, item.number, item.headSha);
      if (!result.ok) {
        if (result.reauth) beginOperatorReauth();
        showErrorToast(result.message);
        return;
      }
      if (!result.note) resolve(repoItemKey(item.repo, item.number));
      notifications.show({
        message:
          result.note ??
          (reviewAction === 'approve-rebase'
            ? 'Approval recorded, squash auto-merge enabled, and branch update requested.'
            : `#${item.number} merged`),
        color: result.note ? 'yellow' : 'green',
      });
    });
  };

  const confirmReviewAction = () => {
    const rebasing = reviewAction === 'approve-rebase';
    modals.openConfirmModal({
      title: `${rebasing ? 'Rebase' : 'Merge'} #${item.number}?`,
      children: (
        <Text size="sm">
          {rebasing ? (
            <>
              This submits an approval as your GitHub user, enables squash
              auto-merge, and requests a branch update for &ldquo;{item.title}
              &rdquo;.
            </>
          ) : (
            <>
              This submits an approval as your GitHub user and squash-merges
              &ldquo;{item.title}&rdquo;. This can&rsquo;t be undone from here.
            </>
          )}
        </Text>
      ),
      labels: {
        confirm: rebasing ? 'Approve & Rebase' : 'Approve & Merge',
        cancel: 'Cancel',
      },
      confirmProps: { color: 'red' },
      onConfirm: handleReviewAction,
    });
  };

  // Match ActionItemCard's primary controls: a behind branch uses the
  // approve/rebase path and may run while CI is stale; a direct merge waits
  // for current CI and refuses known conflicts. GitHub remains authoritative
  // for every other BLOCKED/UNKNOWN case after the approval is submitted.
  const reviewActionDisabled =
    reviewAction === 'approve-merge' &&
    (item.ciRunning || item.mergeableState === 'dirty');

  const editUnchanged =
    editTitle.trim() === item.title && editBody === (item.body ?? '');

  const items = (
    <>
      {canEdit && <Menu.Item onClick={openEdit}>Edit issue</Menu.Item>}
      {canReview && (
        <Menu.Item
          disabled={reviewActionDisabled}
          onClick={confirmReviewAction}
        >
          {reviewAction === 'approve-rebase'
            ? 'Approve & Rebase'
            : 'Approve & Merge'}
        </Menu.Item>
      )}
      {canRebase && (
        <Menu.Item onClick={handleRebase}>Rebase onto base branch</Menu.Item>
      )}
      {assignTargets.map((target) => (
        <Menu.Item key={target} onClick={() => handleAssign(target)}>
          Assign to {target}
        </Menu.Item>
      ))}
      {canClearHumanNeeded && (
        <Menu.Item onClick={handleClearHumanNeeded}>
          Clear needs-human
        </Menu.Item>
      )}
      {canMute && (
        <Menu.Item onClick={onToggleMute}>
          {muted ? 'Unsnooze' : 'Snooze'}
        </Menu.Item>
      )}
      {canClose && (
        <Menu.Item color="red" onClick={confirmClose}>
          Close issue
        </Menu.Item>
      )}
    </>
  );

  const modal = canEdit && (
    <Modal
      opened={editOpened}
      onClose={() => {
        if (!isPending) setEditOpened(false);
      }}
      closeOnClickOutside={!isPending}
      title={`Edit #${item.number}`}
    >
      <form onSubmit={handleEdit}>
        <Stack gap="sm">
          <TextInput
            label="Title"
            required
            value={editTitle}
            onChange={(event) => setEditTitle(event.currentTarget.value)}
            disabled={isPending}
          />
          <Textarea
            label="Body"
            value={editBody}
            onChange={(event) => setEditBody(event.currentTarget.value)}
            autosize
            minRows={10}
            disabled={isPending}
          />
          <Group justify="flex-end" gap="xs">
            <Button
              type="button"
              variant="default"
              disabled={isPending}
              onClick={() => setEditOpened(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              loading={isPending}
              disabled={!editTitle.trim() || editUnchanged}
            >
              Save changes
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );

  return {
    hasActions: true,
    isPending,
    items,
    modal,
    ...(canClose ? { confirmClose } : {}),
  };
}

/**
 * An overflow menu, shared by queue cards and compact rows, for secondary
 * actions (closing an item's loop, clearing a label, or rebasing a PR)
 * without a trip to GitHub. Renders nothing if no action applies to this
 * item.
 */
export function ItemOverflowMenu({
  item,
  muted,
  onToggleMute,
}: {
  item: ActionItem;
  /** Current authenticated viewer's snooze state. The Inbox owns duration
   * selection and persistence. Omit the callback on non-decision surfaces. */
  muted?: boolean;
  onToggleMute?: () => void;
}) {
  const { hasActions, isPending, items, modal } = useItemOverflowMenu(
    item,
    muted,
    onToggleMute,
  );
  if (!hasActions) return null;

  return (
    <>
      <Menu withinPortal position="bottom-end" shadow="md">
        <Menu.Target>
          <ActionIcon
            variant="subtle"
            color="gray"
            disabled={isPending}
            loading={isPending}
            aria-label={`More actions for #${item.number}`}
            style={{ flexShrink: 0 }}
          >
            <IconDotsVertical aria-hidden="true" size={18} stroke={1.7} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>{items}</Menu.Dropdown>
      </Menu>
      {modal}
    </>
  );
}

/**
 * "Close issue" promoted out of the overflow menu, for a row where the
 * orchestrator says the fleet finished and nothing closed the anchor (the
 * "Finished, not closed" claims in Work's claimed-idle section). Same confirm dialog and
 * server action as the menu item, so there is one way to close, not two.
 * Renders nothing when the item cannot be closed from here.
 */
export function CloseIssueButton({ item }: { item: ActionItem }) {
  const { confirmClose, isPending } = useItemOverflowMenu(item);
  if (!confirmClose) return null;
  return (
    <Button
      size="compact-xs"
      variant="default"
      className="operations-primary-action"
      onClick={confirmClose}
      loading={isPending}
      data-testid={`close-issue-${item.number}`}
    >
      Close issue
    </Button>
  );
}
