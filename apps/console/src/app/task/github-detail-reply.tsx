'use client';

import { Button, Group, Select, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import type { ActionItem } from '../../lib/action-items';
import type { Pipeline } from '../../lib/primary-action';
import {
  matchingAgentPipelines,
  selectedReplyPipeline,
  supportedAgentPipelines,
} from '../../lib/watched-repo';
import { type ReplyResult, replyToItem } from '../actions';
import { ReplyDialog } from '../item/reply-dialog';
import { NewSessionCheckbox } from '../new-session-checkbox';
import { RetryReplyDispatch } from '../retry-reply-dispatch';

/** Uses GitHub's existing authenticated reply/admission path. Never adapts
 * a GitHub task key into a native Work mutation. */
export function GithubDetailReply({
  item,
  message,
}: {
  item: ActionItem;
  message?: string;
}) {
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<Pipeline>();
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [retry, setRetry] =
    useState<Extract<ReplyResult, { ok: true }>['retry']>();
  const [pending, startTransition] = useTransition();
  const assigned = selectedReplyPipeline(item.repo, item.labels, item.kind);
  const canStartFresh = item.kind === 'issue' && Boolean(assigned ?? chosen);
  const targets =
    assigned === undefined &&
    matchingAgentPipelines(item.repo, item.labels).length === 0
      ? supportedAgentPipelines(item.repo)
      : [];
  return (
    <Stack gap="xs">
      <Group>
        <Button
          size="compact-sm"
          aria-haspopup="dialog"
          disabled={pending}
          onClick={() => setOpened(true)}
        >
          Reply
        </Button>
      </Group>
      <ReplyDialog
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
              router.refresh();
            }
          })
        }
      >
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
          onDispatched={() => setFeedback(undefined)}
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
