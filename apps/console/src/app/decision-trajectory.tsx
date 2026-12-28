'use client';

import { Anchor, Group, Stack, Text, Title } from '@mantine/core';
import { useEffect, useState } from 'react';

import type { SessionTrajectoryPreview } from '../lib/session-transcript';
import { LazyConsoleMarkdown } from './lazy-console-markdown';

type Message = SessionTrajectoryPreview['messages'][number];

function formReply(text: string) {
  if (!text.startsWith('{')) return;
  try {
    const value: unknown = JSON.parse(text);
    if (
      !value ||
      typeof value !== 'object' ||
      !('question' in value) ||
      typeof value.question !== 'string' ||
      !('values' in value) ||
      !value.values ||
      typeof value.values !== 'object' ||
      Array.isArray(value.values) ||
      Object.keys(value).some((key) => key !== 'question' && key !== 'values')
    )
      return;
    const answers = Object.entries(value.values);
    if (!answers.length || answers.some(([, v]) => typeof v !== 'string'))
      return;
    return { question: value.question, answers };
  } catch {
    // A clipped form or a literal JSON message is still readable as text.
    return;
  }
}

function Turn({
  message,
  sessionHref,
}: {
  message: Message;
  sessionHref: string;
}) {
  const reply = message.role === 'user' && formReply(message.text);
  return (
    <div className="decision-turn" data-speaker={message.role}>
      <Anchor
        className="decision-turn__speaker"
        href={sessionHref + (message.anchor ?? '')}
        title="View message in session"
      >
        {message.role === 'assistant' ? 'Agent' : 'User'}
      </Anchor>
      <div className="conversation">
        {reply ? (
          <>
            <LazyConsoleMarkdown hideImages httpsOnly>
              {reply.question}
            </LazyConsoleMarkdown>
            <dl>
              {reply.answers.map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <LazyConsoleMarkdown hideImages>{message.text}</LazyConsoleMarkdown>
        )}
      </div>
    </div>
  );
}

/**
 * The last messages of a session: the closing one open and earlier ones
 * folded, each speaker linking to its place in the transcript. The Inbox
 * preview and the session page's Latest section both draw it.
 */
export function ConversationPreview({
  messages,
  sessionHref,
  displayedText,
}: {
  messages: Message[];
  sessionHref: string;
  displayedText?: string;
}) {
  const latest = messages.at(-1);
  if (!latest) return null;
  const repeated =
    latest.role === 'assistant' && latest.text.trim() === displayedText?.trim();
  const earlier = messages.slice(0, -1);
  return (
    <>
      {earlier.length > 0 && (
        <details className="decision-history">
          <summary>Earlier messages ({earlier.length})</summary>
          {earlier.map((message, i) => (
            <Turn key={i} message={message} sessionHref={sessionHref} />
          ))}
        </details>
      )}
      {!repeated && <Turn message={latest} sessionHref={sessionHref} />}
      {repeated && latest.anchor && (
        <Anchor size="sm" href={sessionHref + latest.anchor}>
          View latest message in session
        </Anchor>
      )}
      {repeated && !earlier.length && (
        <Text size="sm" c="dimmed">
          The latest message is shown above.
        </Text>
      )}
    </>
  );
}

export function DecisionTrajectory({
  runId,
  sessionId,
  displayedText,
}: {
  runId: string;
  sessionId: string;
  displayedText?: string;
}) {
  const [preview, setPreview] = useState<
    SessionTrajectoryPreview | 'unavailable'
  >();
  const sessionHref = `/sessions/${encodeURIComponent(sessionId)}`;

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ view: 'recent-messages', runId });
    void fetch(`/api${sessionHref}/transcript?${query}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Transcript unavailable');
        const result: SessionTrajectoryPreview = await response.json();
        if (!controller.signal.aborted) setPreview(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview('unavailable');
      });
    return () => controller.abort();
  }, [runId, sessionHref]);

  return (
    <Stack
      gap="xs"
      component="section"
      aria-label="Recent messages"
      className="decision-trajectory"
    >
      <Group justify="space-between">
        <Title order={3} size="h5">
          Recent messages
        </Title>
        <Anchor href={sessionHref} size="sm">
          Open session
        </Anchor>
      </Group>
      {preview && preview !== 'unavailable' && preview.messages.length > 0 ? (
        <ConversationPreview
          sessionHref={sessionHref}
          messages={preview.messages}
          displayedText={displayedText}
        />
      ) : (
        <Text component="p" size="sm" c="dimmed" role="status">
          {preview === undefined
            ? 'Loading recent messages…'
            : preview === 'unavailable'
              ? 'Recent messages are unavailable.'
              : 'No recent messages found in this archive.'}
        </Text>
      )}
    </Stack>
  );
}
