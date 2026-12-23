'use client';

import { Button, Popover, Stack, Textarea } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useEffect, useEffectEvent, useState, useTransition } from 'react';

import type { WatchedRepo } from '../lib/watched-repo';
import { retriggerIssue } from './actions';
import { NewSessionCheckbox } from './new-session-checkbox';
import { beginOperatorReauth, takePendingDraft } from './operator-reauth';
import { createRandomId } from './random-id';
import { showErrorToast } from './show-error-toast';

/**
 * Retrigger-with-steering-note, shared by queue cards and compact rows.
 * Rendered for retryable coding-agent tasks and disabled while a run is in
 * flight. The dispatch pipeline itself is no longer a caller-supplied prop
 * (#1183): the orchestrator derives it from the task's own run history, so
 * this component only needs to know which issue to retry.
 */
export function RetriggerButton({
  repo,
  issueNumber,
  disabled,
  disabledReason,
  onError,
  size = 'compact-sm',
}: {
  repo: WatchedRepo;
  issueNumber: number;
  disabled?: boolean;
  disabledReason?: string;
  onError?: (message: string) => void;
  size?: string;
}) {
  const [fresh, setFresh] = useState(false);
  const [opened, setOpened] = useState(false);
  const [note, setNote] = useState('');
  const [isPending, startTransition] = useTransition();

  // A note typed before GitHub refused the operator's token comes back with
  // the page, in an open popover, ready to send.
  const draftKey = `retrigger:${repo.owner}/${repo.name}#${issueNumber}`;
  const restoreRefusedNote = useEffectEvent(() => {
    const refused = takePendingDraft(draftKey);
    if (refused === undefined) return;
    setNote(refused.text);
    setFresh(refused.fresh === true);
    setOpened(true);
  });
  useEffect(() => restoreRefusedNote(), [draftKey]);

  const handleRetrigger = () => {
    setOpened(false);
    startTransition(async () => {
      const result = await retriggerIssue(
        repo,
        issueNumber,
        createRandomId(),
        note.trim() || undefined,
        fresh ? { resume: false } : {},
      );
      if (!result.ok) {
        if (
          result.reauth &&
          beginOperatorReauth({ draft: { key: draftKey, text: note, fresh } })
        ) {
          notifications.show({
            message: `#${issueNumber}: refreshing your GitHub sign-in. Retrigger again when the page returns; your note is kept.`,
            loading: true,
          });
          return;
        }
        onError?.(result.message);
        showErrorToast(result.message);
        return;
      }
      setNote('');
      setFresh(false);
      notifications.show({
        message: result.note
          ? `#${issueNumber} retriggered — ${result.note}`
          : `#${issueNumber} retriggered`,
        color: 'green',
      });
    });
  };

  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      width={340}
      position="bottom-end"
      withArrow
    >
      <Popover.Target>
        <Button
          variant="default"
          size={size}
          disabled={isPending || disabled}
          loading={isPending}
          title={disabled ? disabledReason : undefined}
          onClick={() => setOpened((prev) => !prev)}
        >
          Retrigger
        </Button>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="xs">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            aria-label="Optional steering note — posted on the issue before the fresh run starts"
            placeholder="Optional steering note — posted on the issue before the fresh run starts"
            autosize
            minRows={2}
          />
          <NewSessionCheckbox
            checked={fresh}
            onChange={setFresh}
            disabled={isPending}
          />
          <Button
            disabled={isPending}
            loading={isPending}
            onClick={handleRetrigger}
            fullWidth
          >
            Retrigger now
          </Button>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
