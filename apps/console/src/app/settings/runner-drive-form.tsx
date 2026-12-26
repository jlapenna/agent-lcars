'use client';

import {
  DISPATCH_PIPELINES,
  PIPELINE_CONTRACTS,
} from '@agent-lcars/dispatch-contracts';
import { Button, NativeSelect, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import type { DriveScope, RunnerDriveSetting } from '@/lib/runner-drive';

import { useHydrated } from '../use-hydrated';
import { saveRunnerDrive } from './runner-drive-actions';

const SCOPES: { value: DriveScope; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'except-reviews', label: 'All except reviews' },
  { value: 'all', label: 'All runs' },
];

export function RunnerDriveForm({
  initial,
}: {
  initial: RunnerDriveSetting | undefined;
}) {
  const [setting, setSetting] = useState(initial);
  const [scopes, setScopes] = useState(initial?.scopes ?? {});
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  const hydrated = useHydrated();
  if (!setting)
    return (
      <Text role="status">
        Setting unavailable. New runs use the one-shot CLI. Reload to retry.
      </Text>
    );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        start(async () => {
          try {
            const result = await saveRunnerDrive({
              revision: setting.revision,
              scopes,
            });
            if ('setting' in result) {
              setSetting(result.setting);
              setScopes(result.setting.scopes);
              setMessage(
                result.kind === 'conflict'
                  ? 'Another operator saved changes. Review the current settings before saving again.'
                  : 'Runner drivers saved.',
              );
            } else
              setMessage(
                'Could not save runner drivers. Reload to check the current settings.',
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
          A driven run can take messages while it works. Changes apply to the
          next run to start.
        </Text>
        <Text size="sm">
          {setting.updatedBy
            ? `Revision ${setting.revision} saved by ${setting.updatedBy} at ${setting.updatedAt}.`
            : 'Revision 0. Never saved.'}
        </Text>
        {DISPATCH_PIPELINES.map((pipeline) => (
          <NativeSelect
            key={pipeline}
            label={PIPELINE_CONTRACTS[pipeline].displayName}
            data={SCOPES}
            value={scopes[pipeline] ?? 'off'}
            disabled={pending || !hydrated}
            onChange={(event) =>
              setScopes({
                ...scopes,
                [pipeline]: event.currentTarget.value as DriveScope,
              })
            }
          />
        ))}
        <Button
          type="submit"
          loading={pending}
          disabled={DISPATCH_PIPELINES.every(
            (pipeline) =>
              (scopes[pipeline] ?? 'off') ===
              (setting.scopes[pipeline] ?? 'off'),
          )}
        >
          Save runner drivers
        </Button>
        <Text size="sm" role="status">
          {message}
        </Text>
      </Stack>
    </form>
  );
}
