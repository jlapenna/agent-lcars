'use client';

import { expandWorkflow, ulid } from '@agent-lcars/work';
import { Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { z } from 'zod';

import { cancelWorkflow, createWorkflow } from './actions';
import { DependencyGraph } from './dependency-graph';

function parsePlan(source: string) {
  try {
    return { plan: expandWorkflow(JSON.parse(source)) };
  } catch (error) {
    if (!(error instanceof z.ZodError))
      return { message: 'Enter valid JSON to preview the workflow.' };
    const issue = error.issues[0];
    return {
      message: issue
        ? [issue.path.join('.'), issue.message].filter(Boolean).join(' · ')
        : 'Invalid workflow plan.',
    };
  }
}

function draft(repo: string, template: 'custom' | 'audit-v1' | 'repairs-v1') {
  const audit = template === 'audit-v1';
  return JSON.stringify(
    template === 'custom'
      ? {
          title: 'Release review',
          steps: [
            {
              key: 'review',
              spec: {
                title: 'Review release readiness',
                description:
                  'Read the release notes and report unresolved risks. Do not edit files.',
                target: { repo },
                pipeline: 'codex',
                deliverable: 'report',
              },
            },
          ],
        }
      : {
          template,
          repo,
          title: audit ? 'Documentation audit' : 'Independent repairs',
          checks: audit
            ? [
                {
                  key: 'api',
                  description:
                    'Compare API reference examples against their handlers.',
                },
                {
                  key: 'setup',
                  description:
                    'Compare documented setup steps against setup scripts.',
                },
              ]
            : [
                {
                  key: 'links',
                  description:
                    'Check for broken relative README links. Repair confirmed failures in a protected PR.',
                },
              ],
          ...(audit
            ? {
                consolidate:
                  'Verify each finding on main. Open one docs-only PR or return an explicit no-op.',
              }
            : {}),
          verify: audit
            ? 'Check the merge or independently verify the no-op.'
            : 'Recheck the links at the exact merge.',
          report:
            'Summarize each finding, PR, verification result and outstanding gap.',
        },
    null,
    2,
  );
}

export function WorkflowControls(props: { repo: string } | { id: string }) {
  const router = useRouter();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const creating = 'repo' in props;
  const label = creating ? 'New workflow' : 'Cancel workflow';
  const [source, setSource] = useState(() =>
    creating ? draft(props.repo, 'custom') : '',
  );
  const [edited, setEdited] = useState(false);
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
              <Group gap="xs" aria-label="Workflow templates" role="group">
                {(['custom', 'audit-v1', 'repairs-v1'] as const).map(
                  (type, i) => (
                    <Button
                      key={type}
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        if (
                          edited &&
                          !window.confirm('Replace your edited draft?')
                        )
                          return;
                        setSource(draft(props.repo, type));
                        setEdited(false);
                        setError('');
                        setKey(ulid());
                      }}
                    >
                      {['Custom plan', 'Audit', 'Independent repairs'][i]}
                    </Button>
                  ),
                )}
              </Group>
              <Textarea
                data-autofocus
                label="Workflow plan (JSON)"
                description="Edit the template or plan. Review the expanded steps before starting."
                autosize
                minRows={6}
                maxRows={9}
                value={source}
                onChange={(e) => {
                  setSource(e.currentTarget.value);
                  setEdited(true);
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
