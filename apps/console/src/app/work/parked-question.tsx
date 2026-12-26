'use client';

import { Button, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import type { ActionItem } from '../../lib/action-items';
import { repoItemKey } from '../../lib/watched-repo';
import { type ActionResult, continueGithubWork } from '../actions';
import { ReplyDialog } from '../item/reply-dialog';
import { NewSessionCheckbox } from '../new-session-checkbox';
import { AgentForm, useAgentQuestion } from './agent-form';
import { useResolution } from './triage';

export interface Question {
  runId: string;
  ask: string;
  options: string[];
  comment?: string;
}

export function ParkedQuestion({
  id,
  question,
  label,
}: {
  id: string;
  question: Question;
  label: string;
}) {
  const asked = useAgentQuestion(id, question.runId);
  return (
    <section
      aria-label="Decision needed"
      className="desk-brief"
      data-attention="true"
    >
      <div className="desk-question">
        <small>Agent paused · {label}</small>
        {asked?.form ? (
          <AgentForm view={asked} />
        ) : (
          <strong>{question.ask}</strong>
        )}
        {!asked?.form && question.options.length > 0 && (
          <ul aria-label="Options from the agent">
            {question.options.map((option) => (
              <li key={option}>{option}</li>
            ))}
          </ul>
        )}
        {question.comment && (
          <div className="desk-comment">
            <small>Your GitHub comment</small>
            <p>{question.comment}</p>
            <p>Review and send this comment to the agent to continue.</p>
          </div>
        )}
      </div>
    </section>
  );
}

export function AnswerAgent({
  item,
  question,
}: {
  item: ActionItem;
  question: Question;
}) {
  const router = useRouter();
  const resolve = useResolution();
  // Freeze the suggested text while the dialog is open. Only edits survive close.
  const [suggestion, setSuggestion] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const answer = draft ?? suggestion ?? '';
  const [fresh, setFresh] = useState(false);
  const [feedback, setFeedback] = useState<ActionResult>();
  const [pending, start] = useTransition();
  const asked = useAgentQuestion(
    repoItemKey(item.repo, item.number),
    question.runId,
  );
  // The question is answered where it is shown.
  if (asked?.form) return null;
  if (feedback?.ok) return <Text role="status">{feedback.note}</Text>;
  return (
    <Stack gap="xs">
      <Button
        size="compact-sm"
        aria-haspopup="dialog"
        onClick={() => setSuggestion(question.comment ?? '')}
      >
        Answer agent
      </Button>
      <ReplyDialog
        title="Answer agent"
        submitLabel="Send to agent"
        inputLabel="Instructions for the agent"
        context={{
          title: item.title,
          message: [
            question.ask,
            ...question.options.map((option) => '• ' + option),
          ].join('\n'),
        }}
        opened={suggestion !== undefined}
        pending={pending}
        text={answer}
        onChange={setDraft}
        onClose={() => setSuggestion(undefined)}
        onSend={() =>
          start(async () => {
            const text = answer.trim();
            if (!text) return;
            const result = await continueGithubWork(
              item.repo,
              item.number,
              question.runId,
              text,
              fresh,
            );
            setFeedback(result);
            if (result.ok) {
              setSuggestion(undefined);
              if (!resolve(repoItemKey(item.repo, item.number)))
                router.refresh();
            }
          })
        }
      >
        <Text size="sm">
          This starts another round of work without posting a GitHub comment.
        </Text>
        {item.kind === 'issue' && (
          <NewSessionCheckbox
            checked={fresh}
            onChange={setFresh}
            disabled={pending}
          />
        )}
        {feedback && <Text role="alert">{feedback.message}</Text>}
      </ReplyDialog>
    </Stack>
  );
}
