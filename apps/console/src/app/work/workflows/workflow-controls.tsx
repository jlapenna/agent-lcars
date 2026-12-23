'use client';

import { ulid, workflowPlanSchema } from '@agent-lcars/work';
import { Button, Modal, Stack, Text, Textarea } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { cancelWorkflow, createWorkflow } from './actions';

export function WorkflowControls(props: { repo: string } | { id: string }) {
  const router = useRouter();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const creating = 'repo' in props;
  const label = creating ? 'New workflow' : 'Cancel workflow';
  const [source, setSource] = useState(() =>
    creating
      ? JSON.stringify(
          {
            title: 'Release review',
            steps: [
              {
                key: 'review',
                spec: {
                  title: 'Review release readiness',
                  description:
                    'Read the release notes and report unresolved risks. Do not edit files.',
                  target: { repo: props.repo },
                  pipeline: 'codex',
                  deliverable: 'report',
                },
              },
            ],
          },
          null,
          2,
        )
      : '',
  );
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const [err, view] = creating
        ? await createWorkflow({
            id: key,
            plan: workflowPlanSchema.parse(JSON.parse(source)),
          })
        : await cancelWorkflow({ id: key });
      if (err) {
        setError(err.message);
        return;
      }
      setKey('');
      if (creating) router.push('/work/workflows?id=' + view.id);
      router.refresh();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Request failed. Retry with the same workflow id.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        variant={creating ? 'filled' : 'outline'}
        onClick={() => {
          setKey(creating ? ulid() : props.id);
          setError('');
        }}
      >
        {label}
      </Button>
      <Modal
        opened={!!key}
        title={label}
        onClose={() => {
          if (!busy) setKey('');
        }}
        size="lg"
      >
        <Stack>
          <Text size="sm" c="dimmed">
            {key}
          </Text>
          {creating ? (
            <Textarea
              label="Workflow plan (JSON)"
              description="Give each step a key and either a Work spec or an existing workId. Add needs to wait for other steps."
              autosize
              minRows={10}
              maxRows={20}
              value={source}
              onChange={(e) => setSource(e.currentTarget.value)}
              disabled={busy}
            />
          ) : (
            <Text>
              Stop pending steps and cancel unfinished work created by this
              workflow? Linked work and completed merges are unaffected.
            </Text>
          )}
          {error && <Text role="alert">{error}</Text>}
          <Button loading={busy} onClick={() => void submit()}>
            {creating ? 'Start workflow' : 'Confirm cancellation'}
          </Button>
        </Stack>
      </Modal>
    </>
  );
}
