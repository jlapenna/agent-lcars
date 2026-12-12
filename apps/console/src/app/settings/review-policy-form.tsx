'use client';

import { Button, Checkbox, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import type { EffectiveReviewPolicy } from '@/lib/review-policy';

import { saveReviewPolicy } from './review-policy-actions';

export function ReviewPolicyForm({
  initial,
  labels,
}: {
  initial: EffectiveReviewPolicy;
  labels: string[];
}) {
  const [policy, setPolicy] = useState(initial);
  const [edit, setEdit] = useState(initial);
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  if (!policy.available)
    return (
      <Text role="status">
        Policy unavailable. Model review starts and automatic approvals are
        blocked. Reload to retry.
      </Text>
    );
  const controls = [
    [
      'automaticModelReviewsEnabled',
      'Automatic model reviews',
      'Run model reviews for new pull request activity.',
    ],
    [
      'manualReviewLabelsEnabled',
      'Operator label requests while paused',
      labels.join(', '),
    ],
    [
      'automaticApprovalEnabled',
      'Automatic approval while paused',
      'Allow eligible pull requests to receive approval without a model review. A live operator review takes precedence.',
    ],
  ] as const;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        start(async () => {
          try {
            const result = await saveReviewPolicy({
              revision: policy.revision,
              automaticModelReviewsEnabled: edit.automaticModelReviewsEnabled,
              manualReviewLabelsEnabled: edit.manualReviewLabelsEnabled,
              automaticApprovalEnabled: edit.automaticApprovalEnabled,
            });
            if ('policy' in result && result.policy) {
              setPolicy(result.policy);
              setEdit(result.policy);
              setMessage(
                result.kind === 'conflict'
                  ? 'Another operator saved changes. Review the current settings before saving again.'
                  : 'Review policy saved.',
              );
            } else
              setMessage(
                'Could not save the review policy. Reload to check the current settings.',
              );
          } catch {
            setMessage(
              'Could not confirm the save. Reload to check the current settings.',
            );
          }
        });
      }}
    >
      <Stack gap="sm">
        <Text size="sm">
          Automatic model reviews are{' '}
          {policy.automaticModelReviewsEnabled ? 'enabled' : 'paused'}.{' '}
          {policy.updatedBy
            ? `Revision ${policy.revision} saved by ${policy.updatedBy} at ${policy.updatedAt}.`
            : 'Using deployment defaults.'}
        </Text>
        {controls.map(([key, label, description]) => (
          <Checkbox
            key={key}
            label={label}
            description={description}
            checked={edit[key]}
            disabled={pending}
            onChange={(event) =>
              setEdit({ ...edit, [key]: event.currentTarget.checked })
            }
          />
        ))}
        <Button
          type="submit"
          loading={pending}
          disabled={!controls.some(([key]) => edit[key] !== policy[key])}
        >
          Save review policy
        </Button>
        <Text size="sm" role="status">
          {message}
        </Text>
      </Stack>
    </form>
  );
}
