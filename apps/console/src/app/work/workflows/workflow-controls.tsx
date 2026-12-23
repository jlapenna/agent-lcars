'use client';

import { ulid, workflowPlanSchema } from '@agent-lcars/work';
import { Button, Modal, Stack, Text, Textarea } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { cancelWorkflow, createWorkflow } from './actions';
import { DependencyGraph } from './dependency-graph';

function parsePlan(source: string) {
  try {
    const result = workflowPlanSchema.safeParse(JSON.parse(source));
    if (result.success) return { plan: result.data };
    const issue = result.error.issues[0];
    return {
      message: issue
        ? [issue.path.join('.'), issue.message].filter(Boolean).join(' · ')
        : 'Invalid workflow plan.',
    };
  } catch {
    return { message: 'Enter valid JSON to preview the workflow.' };
  }
}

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
  const preview = creating && key ? parsePlan(source) : undefined;
  async function submit() {
    if (creating && !preview?.plan) return;
    setBusy(true);
    setError('');
    try {
      const [err, view] = preview?.plan
        ? await createWorkflow({
            id: key,
            plan: preview.plan,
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
        size={creating ? 'xl' : 'lg'}
      >
        <Stack>
          <Text size="sm" c="dimmed">
            {key}
          </Text>
          {creating ? (
            <>
              <Textarea
                data-autofocus
                label="Workflow plan (JSON)"
                description="Give each step a key and either a Work spec or an existing workId. Add needs to wait for other steps."
                autosize
                minRows={6}
                maxRows={9}
                value={source}
                onChange={(e) => {
                  setSource(e.currentTarget.value);
                  setError('');
                }}
                disabled={busy}
              />
              {preview?.plan ? (
                <DependencyGraph plan={preview.plan} />
              ) : (
                <Text role="status">{preview?.message}</Text>
              )}
            </>
          ) : (
            <Text>
              Stop pending steps and cancel unfinished work created by this
              workflow? Linked work and completed merges are unaffected.
            </Text>
          )}
          {error && <Text role="alert">{error}</Text>}
          <Button
            disabled={creating && !preview?.plan}
            loading={busy}
            onClick={() => void submit()}
          >
            {creating ? 'Start workflow' : 'Confirm cancellation'}
          </Button>
        </Stack>
      </Modal>
    </>
  );
}
