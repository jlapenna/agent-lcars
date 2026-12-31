'use client';

import { Button, Stack, Text, Textarea } from '@mantine/core';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useTransition,
} from 'react';

import { humanDecisionFromHandoff, humanDecisionReply } from '../lib/human-ask';
import { HumanAsk, HumanDecisionButtons } from './human-decision-buttons';
import { HumanNeededSummary } from './human-needed-summary';
import {
  nativeCardText,
  nativeCardTime,
  type NativeDecisionCard,
} from './inbox-card';
import { WorkItemSummary } from './item/item-summary';
import { LazyConsoleMarkdown } from './lazy-console-markdown';
import { NewSessionCheckbox } from './new-session-checkbox';
import { RelativeTime } from './relative-time';
import { replyAdmissionMessage } from './reply-admission-message';
import { AgentForm, useAgentQuestion } from './work/agent-form';
import type { ReplyAction } from './work/work-actions';

export function NativeDecisionDetail({
  card,
  trajectory,
  draftOnly = false,
  replyToWorkItem,
  onReplyAdmitted,
  onReplyDraftChange,
}: {
  card: NativeDecisionCard;
  trajectory?: React.ReactNode;
  /** The selected decision left the queue during editing. Only its draft is current. */
  draftOnly?: boolean;
  replyToWorkItem?: ReplyAction;
  onReplyAdmitted?: (message: string) => void;
  onReplyDraftChange?: (hasDraft: boolean) => void;
}) {
  const { work, canReply } = card;
  const parked = !draftOnly && work.state === 'parked';
  const decision =
    parked && !card.waitingOnEvent
      ? humanDecisionFromHandoff(nativeCardText(card))
      : undefined;
  const parkedRunId = parked ? work.runs.at(-1)?.runId : undefined;
  const { asked, unknown, unread, notice } = useAgentQuestion(
    work.anchor.workId,
    card.waitingOnEvent ? undefined : parkedRunId,
  );
  const submitting = useRef(false);
  const [answeredRunId, setAnsweredRunId] = useState<string>();
  const [fresh, setFresh] = useState(false);
  const [text, setText] = useState('');
  const [feedback, setFeedback] = useState<string>();
  const [pending, startTransition] = useTransition();
  // A previous read for this round keeps the editor mounted during live
  // refreshes. Only a successful current read permits submission.
  const showEditor = replyToWorkItem && (canReply || text || pending);
  const notifyDraft = useEffectEvent((hasDraft: boolean) =>
    onReplyDraftChange?.(hasDraft),
  );
  useEffect(() => {
    notifyDraft(Boolean(text) || pending);
  }, [text, pending]);
  const router = useRouter();
  const reply = (body: string, decisionRunId?: string) => {
    if (!replyToWorkItem || !canReply || !body.trim() || submitting.current)
      return;
    submitting.current = true;
    startTransition(async () => {
      try {
        const [error, result] = await replyToWorkItem({
          id: work.anchor.workId,
          text: body.trim(),
          ...(decisionRunId === undefined && fresh ? { resume: false } : {}),
          ...(decisionRunId === undefined
            ? {}
            : {
                requestId: `inbox-decision:${decisionRunId}`,
                expectedParkedRunId: decisionRunId,
              }),
        });
        if (error) {
          setFeedback(error.message);
          return;
        }
        setAnsweredRunId(parkedRunId);
        setText('');
        setFresh(false);
        const message = replyAdmissionMessage(
          result?.resumed === true,
          decisionRunId === undefined && fresh,
        );
        if (onReplyAdmitted) {
          setFeedback(undefined);
          onReplyAdmitted(message);
        } else setFeedback(message);
        router.refresh();
      } finally {
        submitting.current = false;
      }
    });
  };
  return (
    <Stack
      className="decision-pane-state"
      gap="md"
      data-testid="native-decision-detail"
    >
      <WorkItemSummary
        work={work}
        anchor={work.anchor}
        {...(draftOnly && { state: undefined })}
      />
      {!draftOnly &&
        (card.waitingOnEvent ||
          work.state === 'parked' ||
          card.kind === 'report') && (
          <Text size="sm" c="dimmed">
            {card.waitingOnEvent
              ? 'Waiting on event'
              : card.kind === 'report'
                ? 'Report ready'
                : 'Human needed'}{' '}
            · <RelativeTime iso={nativeCardTime(card)} />
          </Text>
        )}
      {decision && decision.ask !== asked?.form?.prompt && (
        <HumanAsk ask={decision.ask} />
      )}
      {asked ? (
        <AgentForm
          notice={notice}
          view={asked}
          disabled={unknown || !canReply}
        />
      ) : (
        notice
      )}
      {!unread && !asked && decision && parkedRunId && (
        <HumanDecisionButtons
          decision={decision}
          disabled={
            !replyToWorkItem ||
            !canReply ||
            unknown ||
            pending ||
            answeredRunId === parkedRunId
          }
          onChoose={(choice) =>
            reply(humanDecisionReply(decision.ask, choice), parkedRunId)
          }
        />
      )}
      {!draftOnly && !decision && card.decisionSummary && (
        <Text size="sm" aria-label="Inbox summary">
          {card.decisionSummary}
        </Text>
      )}
      {parked && !card.waitingOnEvent && (
        <HumanNeededSummary
          key={`${work.id}:${work.runs.at(-1)?.runId}`}
          actions={
            card.humanNeededActions ??
            work.runs.at(-1)?.result?.humanNeededActions
          }
          historical
        />
      )}
      {!draftOnly && nativeCardText(card) && (
        <div className="conversation decision-body">
          {card.question ?? (
            <LazyConsoleMarkdown hideImages>
              {nativeCardText(card)}
            </LazyConsoleMarkdown>
          )}
        </div>
      )}
      {asked || (showEditor && unread) ? null : showEditor ? (
        <>
          <Textarea
            style={{ width: '100%' }}
            label={
              card.kind === 'report' ? 'Ask a follow-up' : 'Reply to the agent'
            }
            placeholder={
              card.kind === 'report'
                ? 'Ask about this report...'
                : 'Reply to the agent...'
            }
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
            autosize
            minRows={3}
          />
          <NewSessionCheckbox
            checked={fresh}
            onChange={setFresh}
            disabled={unknown || !canReply || pending}
          />
          <Button
            onClick={() => reply(text)}
            loading={pending}
            disabled={unknown || !canReply || pending || !text.trim()}
          >
            Reply
          </Button>
        </>
      ) : work.state === 'parked' || card.kind === 'report' ? (
        <Text size="sm" c="dimmed">
          {work.origin.principal === 'svc:fleet-triage' && work.issue
            ? 'Respond on the source issue; its next update will refresh triage.'
            : 'Reply requires a Work operator grant for this pipeline.'}
        </Text>
      ) : (
        <Text size="sm" c="dimmed">
          This work no longer needs a decision.
        </Text>
      )}
      {feedback && (
        <Text role="status" aria-label="Reply status" size="sm">
          {feedback}
        </Text>
      )}
      {!draftOnly && trajectory}
    </Stack>
  );
}
