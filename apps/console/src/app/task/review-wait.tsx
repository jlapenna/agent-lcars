'use client';

import type { PausedReviewWait } from '@agent-lcars/work';
import { Button, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import { inspectReviewWait } from './review-wait-action';

const explanations: Record<PausedReviewWait, string> = {
  'manual-review-active':
    'An accepted manual model review is active on this head.',
  'paused-approval-eligible':
    'This head is eligible for automatic approval while model reviews are paused.',
  'paused-approval-pending':
    'An automatic approval is awaiting a publication receipt for this head.',
  'draft-or-held': 'The pull request is a draft or has an operator hold.',
  'independent-review-required':
    'This head needs independent approval under the current review policy.',
  'work-active':
    'Active LCARS work must settle before paused approval can proceed.',
  'evidence-unavailable':
    'The evidence needed to determine the review status is unavailable.',
};

export function ReviewWait({ repo, number }: { repo: string; number: number }) {
  const [pending, startTransition] = useTransition();
  const [result, setResult] =
    useState<Awaited<ReturnType<typeof inspectReviewWait>>>();
  return (
    <Stack gap="xs" align="flex-start">
      <Button
        variant="default"
        size="compact-sm"
        loading={pending}
        onClick={() =>
          startTransition(async () => {
            setResult(await inspectReviewWait(repo, number));
          })
        }
      >
        Check current review status
      </Button>
      {result !== undefined && (
        <Text size="sm" role="status">
          {result
            ? `${result.head.slice(0, 12)} · ${result.pausedReviewWait ? explanations[result.pausedReviewWait] : (result.reviewDecision ?? 'No review decision recorded.')}`
            : 'Current review status is unavailable.'}
        </Text>
      )}
    </Stack>
  );
}
