'use client';

import { Button, Checkbox, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import type { MergeVerificationSetting } from '@/lib/merge-verification';

import { saveMergeVerification } from './merge-verification-actions';

export function MergeVerificationForm({
  initial,
}: {
  initial: MergeVerificationSetting | undefined;
}) {
  const [setting, setSetting] = useState(initial);
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  if (!setting)
    return (
      <Text role="status">
        Setting unavailable. No verification starts until it can be read. Reload
        to retry.
      </Text>
    );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        start(async () => {
          try {
            const result = await saveMergeVerification({
              revision: setting.revision,
              enabled,
            });
            if ('setting' in result) {
              setSetting(result.setting);
              setEnabled(result.setting.enabled);
              setMessage(
                result.kind === 'conflict'
                  ? 'Another operator saved changes. Review the current settings before saving again.'
                  : 'Merge verification saved.',
              );
            } else
              setMessage(
                'Could not save merge verification. Reload to check the current settings.',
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
          {setting.updatedBy
            ? `Revision ${setting.revision} saved by ${setting.updatedBy} at ${setting.updatedAt}.`
            : 'Revision 0. Never saved.'}
        </Text>
        <Checkbox
          label="Verify merged pull requests automatically"
          description="Start a Codex run after a merge when the review left acceptance criteria unproven. Turning this on again covers only pull requests merged from then on."
          checked={enabled}
          disabled={pending}
          onChange={(event) => setEnabled(event.currentTarget.checked)}
        />
        <Button
          type="submit"
          loading={pending}
          disabled={enabled === setting.enabled}
        >
          Save merge verification
        </Button>
        <Text size="sm" role="status">
          {message}
        </Text>
      </Stack>
    </form>
  );
}
