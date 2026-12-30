'use client';

import { Button, Checkbox, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import type { EffectiveReviewPolicy } from '@/lib/review-policy';

import { PacificTime } from '../pacific-time';
import { useHydrated } from '../use-hydrated';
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
  const hydrated = useHydrated();
  if (!policy.available)
    return (
      <Text role="status">
        Policy unavailable. Code review starts and automatic approvals are
        blocked. Reload to retry.
      </Text>
    );
  const conflictingModes =
    edit.automaticModelReviewsEnabled && edit.automaticApprovalEnabled;
  const controls = [
    [
      'automaticModelReviewsEnabled',
      'Automatic code reviews',
      'Run code reviews for new pull request activity.',
    ],
    [
      'manualReviewLabelsEnabled',
      'Allow manual review labels',
      labels.join(', '),
    ],
    [
      'automaticApprovalEnabled',
      'Automatic approval while paused',
      'Allow eligible pull requests to receive approval without a code review. A live operator review takes precedence.',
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
          {policy.updatedBy ? (
            <>
              Revision {policy.revision} saved by {policy.updatedBy} at{' '}
              <PacificTime value={policy.updatedAt} />.
            </>
          ) : (
            'Revision 0. Using App Hosting rollout defaults.'
          )}
        </Text>
        <Text size="sm">
          Effective policy currently has automatic code reviews{' '}
          {policy.automaticModelReviewsEnabled ? 'enabled' : 'paused'}, operator
          label requests{' '}
          {policy.manualReviewLabelsEnabled &&
          !policy.automaticModelReviewsEnabled
            ? 'on'
            : 'off'}
          , and automatic approval while paused{' '}
          {policy.automaticApprovalEnabled ? 'on' : 'off'}.
        </Text>
        {controls.map(([key, label, description]) => (
          <Checkbox
            key={key}
            label={label}
            description={description}
            checked={edit[key]}
            disabled={pending || !hydrated}
            onChange={(event) =>
              setEdit({ ...edit, [key]: event.currentTarget.checked })
            }
          />
        ))}
        {conflictingModes && (
          <Text size="sm" role="alert">
            Turn off automatic code reviews to enable automatic approval while
            paused.
          </Text>
        )}
        <Button
          type="submit"
          loading={pending}
          disabled={
            conflictingModes ||
            !controls.some(([key]) => edit[key] !== policy[key])
          }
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
