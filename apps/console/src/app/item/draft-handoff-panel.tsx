'use client';

import type { DeliveryBinding } from '@agent-lcars/orchestrator';
import { Button, Stack, Text, TextInput } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { OpsPanel } from '../ops-primitives';
import { releaseDraftItem } from '../work/actions';

export function DraftHandoffPanel({
  id,
  delivery,
  canRelease,
}: {
  id: string;
  delivery: DeliveryBinding;
  canRelease: boolean;
}) {
  const [head, setHead] = useState(delivery.head);
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <OpsPanel title="Draft handoff">
      <Stack gap="xs">
        <Text fw={600}>Draft held · Unlanded</Text>
        <Text>Release owner · {delivery.hold?.releasePrincipal}</Text>
        <a href={`https://github.com/${delivery.repo}/pull/${delivery.number}`}>
          {delivery.repo}#{delivery.number}
        </a>
        <Text size="sm">
          Ready and arm the PR through its normal publication workflow, then
          release the reviewed head here.
        </Text>
        {canRelease && (
          <>
            <TextInput
              label="Reviewed head"
              value={head}
              onChange={(event) => setHead(event.currentTarget.value)}
              disabled={pending}
            />
            {error && <Text role="alert">{error}</Text>}
            <Button
              variant="default"
              loading={pending}
              disabled={!/^[a-f0-9]{40}$/u.test(head)}
              onClick={() =>
                start(async () => {
                  setError('');
                  try {
                    const [err] = await releaseDraftItem({ id, head });
                    if (err) setError(err.message);
                    else router.refresh();
                  } catch {
                    setError(
                      'Could not confirm release. Check the PR and retry this same head.',
                    );
                  }
                })
              }
            >
              Release draft
            </Button>
          </>
        )}
      </Stack>
    </OpsPanel>
  );
}
