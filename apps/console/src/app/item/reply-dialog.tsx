'use client';

import { Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import type { ReactNode } from 'react';

/** The caller owns the draft and admission so closing the dialog never
 * discards a reply or changes which service receives it. */
export function ReplyDialog({
  context,
  title,
  submitLabel,
  inputLabel,
  followUp,
  opened,
  pending,
  text,
  onChange,
  onClose,
  onSend,
  children,
}: {
  title?: string;
  submitLabel?: string;
  inputLabel?: string;
  context?: { title: string; message?: string };
  followUp?: boolean;
  opened: boolean;
  pending: boolean;
  text: string;
  onChange: (text: string) => void;
  onClose: () => void;
  onSend: () => void;
  children?: ReactNode;
}) {
  return (
    <Modal
      opened={opened}
      title={title ?? (followUp ? 'Follow up' : 'Reply')}
      closeButtonProps={{ 'aria-label': 'Close' }}
      onClose={onClose}
      size="lg"
    >
      <Stack gap="sm">
        {context && (
          <Text fw={600} style={{ overflowWrap: 'anywhere' }}>
            {context.title}
          </Text>
        )}
        {context?.message && (
          <Text
            size="sm"
            style={{
              maxHeight: '25dvh',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            }}
          >
            {context.message}
          </Text>
        )}
        <Textarea
          data-autofocus
          label={inputLabel ?? 'Reply to the agent'}
          value={text}
          onChange={(event) => onChange(event.currentTarget.value)}
          placeholder={
            inputLabel ??
            (followUp
              ? 'What should the agent do next?'
              : 'Reply to the agent...')
          }
          disabled={pending}
          autosize
          minRows={4}
          maxRows={10}
        />
        {children}
        <Group justify="flex-end">
          <Button
            disabled={pending || !text.trim()}
            loading={pending}
            onClick={onSend}
          >
            {submitLabel ?? 'Send reply'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
