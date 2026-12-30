'use client';

import {
  DISPATCH_PIPELINES,
  PIPELINE_CONTRACTS,
} from '@agent-lcars/dispatch-contracts';
import { Button, NativeSelect, Stack, Text } from '@mantine/core';
import { useState, useTransition } from 'react';

import type { AgentDispatchSetting } from '@/lib/agent-dispatch';

import { PacificTime } from '../pacific-time';
import { useHydrated } from '../use-hydrated';
import { saveAgentDispatch } from './agent-dispatch-actions';

export function AgentDispatchForm({
  initial,
}: {
  initial: AgentDispatchSetting | undefined;
}) {
  const [setting, setSetting] = useState(initial);
  const [off, setOff] = useState(initial?.off ?? []);
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  const hydrated = useHydrated();
  if (!setting)
    return (
      <Text role="status">
        Setting unavailable. No new runs start. Reload to retry.
      </Text>
    );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        start(async () => {
          try {
            const result = await saveAgentDispatch({
              revision: setting.revision,
              off,
            });
            if ('setting' in result) {
              setSetting(result.setting);
              setOff(result.setting.off);
              setMessage(
                result.kind === 'conflict'
                  ? 'Another operator saved changes. Review the current settings before saving again.'
                  : 'Coding agents saved.',
              );
            } else
              setMessage(
                'Could not save coding agents. Reload to check the current settings.',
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
          Off stops starting an agent&apos;s runs. They wait until it is on
          again. Runs already started go on.
        </Text>
        <Text size="sm">
          {setting.updatedBy ? (
            <>
              Revision {setting.revision} saved by {setting.updatedBy} at{' '}
              <PacificTime value={setting.updatedAt} />.
            </>
          ) : (
            'Revision 0. Never saved.'
          )}
        </Text>
        {DISPATCH_PIPELINES.map((pipeline) => (
          <NativeSelect
            key={pipeline}
            label={PIPELINE_CONTRACTS[pipeline].displayName}
            data={['On', 'Off']}
            value={off.includes(pipeline) ? 'Off' : 'On'}
            disabled={pending || !hydrated}
            onChange={(event) =>
              setOff(
                DISPATCH_PIPELINES.filter((other) =>
                  other === pipeline
                    ? event.currentTarget.value === 'Off'
                    : off.includes(other),
                ),
              )
            }
          />
        ))}
        <Button
          type="submit"
          loading={pending}
          disabled={DISPATCH_PIPELINES.every(
            (pipeline) =>
              off.includes(pipeline) === setting.off.includes(pipeline),
          )}
        >
          Save coding agents
        </Button>
        <Text size="sm" role="status">
          {message}
        </Text>
      </Stack>
    </form>
  );
}
