'use client';

import { Button, Group, Stack, Text } from '@mantine/core';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';

import {
  sessionMessageStatusLabel,
  sessionMessageTyped,
  type SessionMessageView,
} from '@/lib/session-message-view';

import { ReplyDialog } from '../item/reply-dialog';
import { RelativeTime } from '../relative-time';
import {
  readSessionMessagesAction,
  sendSessionMessageAction,
} from './session-message-actions';

/** How often a message that is still sending is looked at again. */
const POLL_MS = 3_000;

export interface SessionMessageTarget {
  sessionId: string;
  /** What the dialog calls the session. */
  title: string;
  /** The workstation that will type the message. */
  host: string;
}

/**
 * The button and dialog that send an admin's message to a live workstation
 * session (docs/console-information-architecture.md, "Message a local
 * session"). The draft survives a failed send and a closed dialog.
 */
export function SessionMessageButton({
  target,
  label,
  disabledReason,
  onMessages,
  onDraftChange,
}: {
  target: SessionMessageTarget;
  label: string;
  /** Why the button cannot be used right now, if it cannot. */
  disabledReason?: string;
  /** The session's messages after a send that changed them. */
  onMessages?: (messages: SessionMessageView[]) => void;
  /** Whether a message is being written or sent. The draft and its id live
   * in this component, so whoever mounts it keeps it mounted meanwhile. */
  onDraftChange?: (hasDraft: boolean) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState(false);
  // One id per text: the same text sent again after a failure or a lost
  // answer is stored and published once, and an edited draft is a new
  // message.
  const messageId = useRef<string | undefined>(undefined);
  const notifyDraft = useEffectEvent((hasDraft: boolean) =>
    onDraftChange?.(hasDraft),
  );
  useEffect(() => {
    notifyDraft(opened || pending || Boolean(text));
  }, [opened, pending, text]);

  const send = useCallback(async () => {
    setPending(true);
    setError(undefined);
    messageId.current ??= crypto.randomUUID();
    try {
      const result = await sendSessionMessageAction({
        sessionId: target.sessionId,
        messageId: messageId.current,
        text,
      });
      if (!result.ok) {
        setError(result.error);
        // A failed send can still have changed what the session lists.
        if (result.messages) onMessages?.(result.messages);
        // This message is finished: the draft sent again is a new one.
        if (result.renew) messageId.current = undefined;
        return;
      }
      messageId.current = undefined;
      setText('');
      setOpened(false);
      setSent(true);
      onMessages?.(result.messages);
    } catch {
      setError('The message could not be sent.');
    } finally {
      setPending(false);
    }
  }, [onMessages, target.sessionId, text]);

  return (
    <>
      <Group gap="xs" wrap="wrap">
        <Button
          variant="default"
          size="compact-sm"
          disabled={Boolean(disabledReason)}
          onClick={() => {
            setSent(false);
            setOpened(true);
          }}
          data-testid="session-message-open"
        >
          {label}
        </Button>
        {disabledReason && (
          <Text size="xs" c="dimmed">
            {disabledReason}
          </Text>
        )}
        {sent && !onMessages && (
          <Text size="xs" c="dimmed" role="status">
            Sent to {target.host}. Open the session to see what became of it.
          </Text>
        )}
      </Group>
      <ReplyDialog
        title={label}
        submitLabel="Send"
        inputLabel="Message"
        context={{
          title: target.title,
          message: `${target.host} types this into the session's terminal as its next turn.`,
        }}
        opened={opened}
        pending={pending}
        text={text}
        onChange={(next) => {
          if (next !== text) messageId.current = undefined;
          setText(next);
        }}
        onClose={() => setOpened(false)}
        onSend={() => void send()}
      >
        {error && (
          <Text
            size="sm"
            c="red"
            role="alert"
            data-testid="session-message-error"
          >
            {error}
          </Text>
        )}
      </ReplyDialog>
    </>
  );
}

/**
 * The session page's message control: the button for a session that can be
 * messaged, and the last messages sent to it with what became of each.
 */
export function SessionMessages({
  sessionId,
  target,
  initial,
}: {
  sessionId: string;
  /** Undefined when the session cannot be messaged now. */
  target?: SessionMessageTarget;
  initial: SessionMessageView[];
}) {
  const [messages, setMessages] = useState(initial);
  // The page's own refresh brings messages sent elsewhere, such as an Inbox
  // reply in another tab. One that raced a newer poll is corrected by the
  // next poll, which runs while a message is still sending.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setMessages(initial);
  }
  const sending = messages.some((message) => message.status === 'sending');

  useEffect(() => {
    if (!sending) return;
    let stopped = false;
    const timer = setInterval(() => {
      // A failed read keeps what is shown; the next one tries again.
      readSessionMessagesAction(sessionId).then(
        (next) => {
          if (!stopped && next) setMessages(next);
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [sessionId, sending]);

  if (!target && messages.length === 0) return null;
  return (
    <Stack gap="xs" data-testid="session-messages">
      {target && (
        <SessionMessageButton
          target={target}
          label="Message session"
          disabledReason={
            // One the Console could not confirm can be sent again unchanged.
            sending && !messages.some((message) => message.sendUnconfirmed)
              ? 'A message is on its way to this session.'
              : undefined
          }
          onMessages={setMessages}
        />
      )}
      {messages.length > 0 && (
        <Stack
          gap={6}
          component="ul"
          style={{ listStyle: 'none', padding: 0, margin: 0 }}
        >
          {messages.map((message) => (
            <Stack
              key={message.messageId}
              component="li"
              gap={2}
              data-testid="session-message"
              data-status={message.status}
            >
              <Text size="xs" c="dimmed">
                {message.author} · <RelativeTime iso={message.createdAt} />
              </Text>
              <Text
                size="sm"
                style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {message.text}
              </Text>
              <Text
                size="xs"
                c={
                  message.status === 'sending' ||
                  sessionMessageTyped(message.status)
                    ? 'dimmed'
                    : 'orange'
                }
                role={message.status === 'sending' ? 'status' : undefined}
                data-testid="session-message-status"
              >
                {sessionMessageStatusLabel(message)}
              </Text>
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  );
}
