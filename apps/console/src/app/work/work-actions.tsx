'use client';

import type { ItemState, RetryBlocked } from '@agent-lcars/work/derive';
import { Anchor, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { itemHref } from '../../lib/item-href';
import type { WatchedRepo } from '../../lib/watched-repo';
import { ReplyDialog } from '../item/reply-dialog';
import { NewSessionCheckbox } from '../new-session-checkbox';
import { QuickTaskButton } from '../quick-task-button';
import { replyAdmissionMessage } from '../reply-admission-message';
import { showErrorToast } from '../show-error-toast';
import { useResolution } from '../work/triage';
import {
  AgentForm,
  hasInteractionContent,
  useAgentQuestion,
} from './agent-form';

/**
 * Deliberately looser than the exact `ProcedureServerFunction` type
 * `actions.ts` exports: this only needs the `[error, data]` tuple shape
 * (see `@orpc/next`'s `ServerFunctionResult`), not its precise error union,
 * so the real `cancelItem`/`redispatchItem`/`replyToWorkItem` server
 * functions (passed down from a server component - a serializable
 * reference, not the component-as-prop trap) and a plain test double both
 * satisfy it.
 */
export type WorkActionResult = readonly [
  { code: string; message: string; data?: unknown } | null,
  unknown,
];
export type CancelAction = (input: {
  id: string;
  runId: string | null;
  state: ItemState;
}) => Promise<WorkActionResult>;
export type RedispatchAction = (input: {
  id: string;
  resume?: boolean;
}) => Promise<WorkActionResult>;
export type ReplyActionResult = readonly [
  { code: string; message: string } | null,
  { resumed: boolean } | undefined,
];
export type ReplyAction = (input: {
  id: string;
  text: string;
  resume?: boolean;
}) => Promise<ReplyActionResult>;

/** Work detail needs the accepted round's identity as well as the admission
 * mode so its confirmation cannot follow a different item or later round. */
type WorkDetailReplyAction = (input: {
  id: string;
  text: string;
  resume?: boolean;
}) => Promise<
  readonly [
    { code: string; message: string } | null,
    (
      | {
          id: string;
          spec: { title: string };
          admittedRunId: string;
          resumed: boolean;
          steered?: true;
        }
      | undefined
    ),
  ]
>;

export function WorkActions({
  id,
  state,
  label,
  context,
  latestRunId,
  cancel,
  redispatch,
  reply,
  recipe = false,
  retryBlocked,
  issueBacked = false,
  workspace = false,
  takesReplies = false,
  showInteraction = false,
  watchedRepos = [],
  repository,
}: {
  id: string;
  state: ItemState;
  /** The item these controls act on, for their accessible names. Every
   *  action here dispatches exactly one work item, but in a list the visible
   *  label cannot say so - a column of buttons reading "Redispatch" beneath
   *  a "Parked work (4)" heading reads as one control over the whole
   *  section, which is how it was reported (#1816). Naming the item makes
   *  the scope unambiguous to a screen reader without lengthening the
   *  button. Omitted on a detail page, where the page itself is the
   *  subject. */
  label?: string;
  context?: { title: string; message?: string };
  latestRunId?: string;
  cancel: CancelAction;
  redispatch?: RedispatchAction;
  /** Optional: Work's `ParkedWorkPanel` renders `WorkActions`
   *  without a reply channel (it has no per-item conversation view to
   *  return to) and keeps its existing Cancel/Retry-only behavior. */
  reply?: WorkDetailReplyAction;
  recipe?: boolean;
  /** Why the server would refuse a retry; shown in place of the control. */
  retryBlocked?: RetryBlocked;
  issueBacked?: boolean;
  workspace?: boolean;
  /** The agent at work reads a reply during its current run. */
  takesReplies?: boolean;
  /** Detail views load the latest public update or form even when read-only. */
  showInteraction?: boolean;
  watchedRepos?: WatchedRepo[];
  repository?: string;
}) {
  const router = useRouter();
  const resolve = useResolution();
  const [isPending, startTransition] = useTransition();
  // A new round arriving through live refresh must not reopen an old dialog.
  const [replyFor, setReplyFor] = useState<string>();
  const round = latestRunId ?? id;
  const [cancelFor, setCancelFor] = useState<Parameters<CancelAction>[0]>();
  const confirming =
    cancelFor?.id === id &&
    cancelFor.runId === (latestRunId ?? null) &&
    cancelFor.state === state;
  const [retryFor, setRetryFor] = useState<string>();
  const [freshRetry, setFreshRetry] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [admission, setAdmission] = useState<{
    id: string;
    runId: string;
    title: string;
    resumed: boolean;
    fresh: boolean;
    steered: boolean;
  }>();

  const {
    view: question,
    unknown,
    unread,
    failed,
    asked,
    notice,
  } = useAgentQuestion(
    id,
    (showInteraction || Boolean(reply)) && !recipe ? latestRunId : undefined,
  );
  const canCancel = state !== 'done' && state !== 'canceled';
  const canRedispatch =
    !unread &&
    !asked &&
    !recipe &&
    !retryBlocked &&
    redispatch !== undefined &&
    (state === 'parked' || state === 'failed');
  // A reply is new information for a stopped item: parked (the agent asked
  // a question) or done ("one more tweak" on a finished item is a reply,
  // not a new item -- spec decision 2). A working agent takes one only when
  // its run can be steered.
  const live = state === 'running' && takesReplies;
  const canReply =
    !unread &&
    !asked &&
    !recipe &&
    retryBlocked !== 'job' &&
    (state === 'parked' || state === 'failed' || state === 'done' || live) &&
    reply !== undefined;
  const hasControls = canCancel || canRedispatch || canReply;

  const blockedNote =
    (state === 'parked' || state === 'failed') && retryBlocked;

  // Canceled items have no controls or admission feedback; read-only or
  // canceled items with a persisted update or form still render it.
  if (
    !unknown &&
    !hasControls &&
    !blockedNote &&
    !hasInteractionContent(question)
  )
    return null;

  const named = (action: string) => (label ? `${action} ${label}` : undefined);

  const runCancel = () => {
    if (!confirming || isPending) return;
    startTransition(async () => {
      const [err] = await cancel(cancelFor);
      if (err) {
        showErrorToast(err.message);
        return;
      }
      setCancelFor(undefined);
      notifications.show({ message: 'Canceled', color: 'green' });
      if (!resolve(id)) router.refresh();
    });
  };

  const runRedispatch = () => {
    if (!redispatch) return;
    startTransition(async () => {
      const [err] = await redispatch({
        id,
        ...(freshRetry && issueBacked ? { resume: false } : {}),
      });
      if (err) {
        showErrorToast(err.message);
        return;
      }
      setRetryFor(undefined);
      setFreshRetry(false);
      notifications.show({ message: 'Retry requested', color: 'green' });
      if (!resolve(id)) router.refresh();
    });
  };

  const continueTask = async (text: string, fresh: boolean) => {
    if (!text || reply === undefined || unknown) return false;
    const [err, result] = await reply({
      id,
      text,
      ...(fresh && !live ? { resume: false } : {}),
    });
    if (err) {
      showErrorToast(err.message);
      return false;
    }
    setAdmission(
      result
        ? {
            id: result.id,
            runId: result.admittedRunId,
            title: result.spec.title,
            resumed: result.resumed,
            fresh,
            steered: result.steered === true,
          }
        : undefined,
    );
    setReplyFor(undefined);
    setFresh(false);
    setReplyText('');
    notifications.show({ message: 'Replied', color: 'green' });
    // A steer leaves the item at work, so it resolves nothing.
    if (result?.steered || !resolve(id)) router.refresh();
    return true;
  };
  const runReply = () => {
    startTransition(async () => {
      await continueTask(replyText.trim(), fresh);
    });
  };

  const retryFirst = canRedispatch && workspace && state === 'failed';
  const retryButton = canRedispatch && (
    <Button
      size="compact-sm"
      variant={retryFirst || !canReply ? 'filled' : 'default'}
      aria-label={named('Retry')}
      aria-haspopup={issueBacked ? 'dialog' : undefined}
      disabled={isPending || unknown}
      loading={isPending}
      onClick={issueBacked ? () => setRetryFor(round) : runRedispatch}
    >
      Retry
    </Button>
  );
  return (
    <Stack gap="xs">
      {question ? (
        <AgentForm
          notice={notice}
          view={question}
          disabled={unknown || reply === undefined}
        />
      ) : (
        notice
      )}
      {blockedNote === 'job' && (
        <Text size="sm">
          This is a run of a repository job, so it can’t be retried or replied
          to here. Start a new run from{' '}
          <Anchor component={Link} href="/work/jobs" inherit>
            Jobs
          </Anchor>
          .
        </Text>
      )}
      {blockedNote === 'delivery' && (
        <Text size="sm">
          Its pull request is still being delivered, so it can’t be retried.
          Reply with what to change instead.
        </Text>
      )}
      {hasControls &&
        admission?.id === id &&
        admission.runId === latestRunId && (
          <Stack gap={2} data-testid="work-reply-confirmation">
            <Text size="xs" c="dimmed">
              {admission.title}
            </Text>
            <Text role="status" size="sm">
              {replyAdmissionMessage(
                admission.resumed,
                admission.fresh,
                admission.steered,
              )}
            </Text>
          </Stack>
        )}
      {canReply && state !== 'done' && (
        <ReplyDialog
          context={context}
          opened={replyFor === round}
          pending={isPending}
          blocked={unknown}
          text={replyText}
          onChange={setReplyText}
          onClose={() => setReplyFor(undefined)}
          onSend={runReply}
        >
          {!live && (
            <NewSessionCheckbox
              checked={fresh}
              onChange={setFresh}
              disabled={isPending}
            />
          )}
          {failed && notice}
        </ReplyDialog>
      )}
      {canCancel && (
        <Modal
          title="Cancel work?"
          opened={confirming}
          closeButtonProps={{ 'aria-label': 'Close', disabled: isPending }}
          closeOnEscape={!isPending}
          closeOnClickOutside={!isPending}
          onClose={() => setCancelFor(undefined)}
        >
          <Stack>
            <Text>{context?.title || label || id}</Text>
            <Text>Stop this task and keep its conversation in Results.</Text>
            <Group justify="flex-end">
              <Button
                variant="default"
                disabled={isPending}
                onClick={() => setCancelFor(undefined)}
              >
                Keep working
              </Button>
              <Button color="red" loading={isPending} onClick={runCancel}>
                Cancel work
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {issueBacked && canRedispatch && (
        <Modal
          opened={retryFor === round}
          title="Retry work"
          onClose={() => setRetryFor(undefined)}
        >
          <Stack>
            <Text>{context?.title ?? label}</Text>
            <NewSessionCheckbox
              checked={freshRetry}
              onChange={setFreshRetry}
              disabled={isPending}
              item={label}
            />
            {failed && notice}
            <Button
              onClick={runRedispatch}
              loading={isPending}
              disabled={unknown}
            >
              Retry work
            </Button>
          </Stack>
        </Modal>
      )}
      {hasControls && (
        <Group gap="xs">
          {retryFirst && retryButton}
          {canReply &&
            (state === 'done' ? (
              <QuickTaskButton
                key={round}
                primary
                watchedRepos={watchedRepos}
                initialRepoKey={repository}
                label="Follow up"
                sourceIdentities={[{ label: 'Task', value: id }]}
                openInWorkspace={workspace}
                followUp={{
                  context: context ?? { title: label ?? id },
                  sourceHref: itemHref({ workId: id }),
                  continueTask,
                  continueBlocked: unknown,
                  continueNotice: failed && notice,
                  draft: { text: replyText, onChange: setReplyText },
                }}
              />
            ) : (
              <Button
                size="compact-sm"
                variant={retryFirst || live ? 'default' : 'filled'}
                aria-label={named('Reply to')}
                aria-haspopup="dialog"
                disabled={isPending}
                onClick={() => setReplyFor(round)}
              >
                Reply
              </Button>
            ))}
          {!retryFirst && retryButton}
          {canCancel && (
            <Button
              variant="subtle"
              color="red"
              size="compact-sm"
              aria-label={named('Cancel')}
              disabled={isPending}
              loading={isPending}
              aria-haspopup="dialog"
              onClick={() =>
                setCancelFor({ id, runId: latestRunId ?? null, state })
              }
            >
              Cancel
            </Button>
          )}
        </Group>
      )}
    </Stack>
  );
}
