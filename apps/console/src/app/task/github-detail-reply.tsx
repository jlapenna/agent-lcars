'use client';

import { Button, Group, Select, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import type { ActionItem } from '../../lib/action-items';
import type { Pipeline } from '../../lib/primary-action';
import { replyOptions, repoItemKey } from '../../lib/watched-repo';
import { type ReplyResult, replyToItem } from '../actions';
import { ReplyDialog } from '../item/reply-dialog';
import { NewSessionCheckbox } from '../new-session-checkbox';
import { RetryReplyDispatch } from '../retry-reply-dispatch';
import { useResolution } from '../work/triage';

/** Uses GitHub's existing authenticated reply/admission path. Never adapts
 * a GitHub task key into a native Work mutation. */
export function GithubDetailReply({
  item,
  message,
  secondary = false,
}: {
  item: ActionItem;
  message?: string;
  secondary?: boolean;
}) {
  const router = useRouter();
  const resolve = useResolution();
  const [opened, setOpened] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<Pipeline>();
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [retry, setRetry] =
    useState<Extract<ReplyResult, { ok: true }>['retry']>();
  const [pending, startTransition] = useTransition();
  const { assigned, targets, freshAvailable } = replyOptions(item);
  const canStartFresh = freshAvailable && Boolean(assigned ?? chosen);
  return (
    <Stack gap="xs">
      <Group>
        <Button
          size="compact-sm"
          variant={secondary ? 'default' : 'filled'}
          aria-haspopup="dialog"
          disabled={pending}
          onClick={() => setOpened(true)}
        >
          {secondary ? 'Reply on GitHub' : 'Reply'}
        </Button>
      </Group>
      <ReplyDialog
        title={secondary ? 'Reply on GitHub' : undefined}
        inputLabel={secondary ? 'GitHub comment' : undefined}
        submitLabel={
          secondary
            ? (assigned ?? chosen)
              ? 'Post and hand off'
              : 'Post comment'
            : undefined
        }
        context={{ title: item.title, message }}
        opened={opened}
        pending={pending}
        text={text}
        onChange={setText}
        onClose={() => setOpened(false)}
        onSend={() =>
          startTransition(async () => {
            const result = await replyToItem(
              item.repo,
              item.number,
              text.trim(),
              assigned ?? chosen,
              {
                handoff: assigned === undefined && chosen !== undefined,
                ...(canStartFresh && fresh ? { resume: false } : {}),
              },
            );
            setFeedback({
              ok: result.ok,
              message: result.ok ? result.note : result.message,
            });
            if (result.ok) {
              setOpened(false);
              setRetry(result.retry);
              setFresh(false);
              setText('');
              if (
                !result.dispatched ||
                result.retry ||
                result.warning ||
                !resolve(repoItemKey(item.repo, item.number))
              )
                router.refresh();
            }
          })
        }
      >
        {secondary && (
          <Text size="sm">
            {(assigned ?? chosen)
              ? `Posts a GitHub comment and requests a handoff to ${assigned ?? chosen}.`
              : 'Posts a GitHub comment only. The agent will stay paused.'}
          </Text>
        )}
        {targets.length > 0 && (
          <Select
            label="Reply, handing off to"
            value={chosen ?? ''}
            data={[
              { value: '', label: 'Comment only' },
              ...targets.map((value) => ({ value, label: value })),
            ]}
            onChange={(value) =>
              setChosen(targets.find((target) => target === value))
            }
            disabled={pending}
          />
        )}
        {canStartFresh && (
          <NewSessionCheckbox
            checked={fresh}
            onChange={setFresh}
            disabled={pending}
          />
        )}
        {feedback && !feedback.ok && (
          <Text role="alert" size="sm">
            {feedback.message}
          </Text>
        )}
      </ReplyDialog>
      {retry && (
        <RetryReplyDispatch
          key={retry.commentId}
          repo={item.repo}
          number={item.number}
          retry={retry}
          onDispatched={(warning) => {
            setFeedback(undefined);
            if (!warning) resolve(repoItemKey(item.repo, item.number));
          }}
        />
      )}
      {feedback?.ok && (
        <Text role="status" size="sm">
          {feedback.message}
        </Text>
      )}
    </Stack>
  );
}
