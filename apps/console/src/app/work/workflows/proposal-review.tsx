'use client';

import { isDispatchPipeline } from '@agent-lcars/dispatch-contracts';
import type { WorkflowPlan } from '@agent-lcars/work';
import {
  Button,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  NativeSelect,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { z } from 'zod';

import { handleProposal, listWorkflowAgents } from './actions';
import { DependencyGraph } from './dependency-graph';
import {
  type DirectoryEntry,
  type Proposal,
  proposedWorkflow,
  readProposal,
} from './proposal';
import type { ProposalCommand } from './proposal-service';

function problem(error: unknown) {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return issue
      ? [issue.path.join('.'), issue.message].filter(Boolean).join(' · ')
      : 'Invalid proposal';
  }
  if (error instanceof SyntaxError)
    return 'Enter a JSON proposal without Markdown.';
  return error instanceof Error ? error.message : 'Could not load proposal';
}

export function ProposalReview({
  repo,
  report,
  origin,
}: {
  repo: string;
  report?: string;
  origin?: { workId: string; runId: string };
}) {
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [directory, setDirectory] = useState<DirectoryEntry[]>();
  const [destination, setDestination] = useState(repo);
  const [source, setSource] = useState(report ?? '');
  const [draft, setDraft] = useState<Proposal>();
  const [implement, setImplement] = useState(new Set<string>());
  const [drafts, setDrafts] = useState<
    Awaited<ReturnType<typeof listWorkflowAgents>>['drafts']
  >([]);
  // A server refresh can replace the Work item's latest round while the
  // controller is editing. Keep the source that produced this preview.
  const [review, setReview] = useState<{
    source: ProposalCommand['source'];
    version: number;
  }>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = directory?.find((entry) => entry.repo === destination);
  function resetApproval() {
    setError('');
    setNotice('');
  }
  function locator() {
    return origin && report === source ? origin : { report: source };
  }
  async function load(input: ProposalCommand['source'] = locator()) {
    resetApproval();
    setBusy(true);
    setImplement(new Set());
    try {
      const original = 'report' in input ? input.report : (report ?? '');
      if (!('id' in input)) readProposal(original);
      const response = await handleProposal({ source: input });
      if (response.error) setError(response.error);
      else if (response.workflowId)
        router.push('/work/workflows?id=' + response.workflowId);
      else if (response.draft) {
        const item = response.draft;
        setDestination(item.repo);
        setDraft(readProposal(item.report));
        setReview({ source: { id: item.id }, version: item.version });
        setNotice(
          'Saved draft loaded. Review coding permissions before approval.',
        );
      } else {
        setReview({ source: input, version: 0 });
        setDraft(readProposal(original));
      }
    } catch (error) {
      setError(problem(error));
    } finally {
      setBusy(false);
    }
  }
  function change(key: string, fields: Partial<Proposal['tasks'][number]>) {
    if (!draft) return;
    resetApproval();
    setDraft({
      ...draft,
      tasks: draft.tasks.map((task) =>
        task.key === key ? { ...task, ...fields } : task,
      ),
    });
  }
  function assign(key: string, enabled: boolean) {
    resetApproval();
    const next = new Set(implement);
    if (enabled) next.add(key);
    else next.delete(key);
    setImplement(next);
  }
  let preview: WorkflowPlan | undefined;
  let invalid = '';
  if (draft && selected) {
    try {
      preview = proposedWorkflow(
        readProposal(JSON.stringify(draft)),
        selected,
        implement,
      );
    } catch (error) {
      invalid = problem(error);
    }
  }
  async function submit(action: 'save' | 'approve') {
    if (!draft || !review || busy || (action === 'approve' && !preview)) return;
    setBusy(true);
    resetApproval();
    try {
      const {
        error,
        workflowId,
        draft: item,
      } = await handleProposal({
        source: review.source,
        change: {
          repo: destination,
          report: JSON.stringify(draft),
          version: review.version,
          ...(action === 'approve'
            ? { action, implement: [...implement] }
            : { action }),
        },
      });
      if (error) setError(error);
      if (workflowId) {
        setOpened(false);
        router.push('/work/workflows?id=' + workflowId);
        router.refresh();
      } else if (item) {
        setReview({ source: { id: item.id }, version: item.version });
        if (!error)
          setNotice('Draft saved. Implementation permissions are never saved.');
        setDrafts([
          {
            id: item.id,
            repo: item.repo,
            title: draft.title,
            updatedAt: item.updatedAt,
          },
          ...drafts.filter((d) => d.id !== item.id),
        ]);
      }
    } catch {
      setError(
        'Submission was not confirmed. Reopen or retry to recover the saved proposal.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function open() {
    resetApproval();
    setDirectory(undefined);
    setOpened(true);
    setDraft(undefined);
    setDestination(repo);
    setSource(report ?? '');
    setBusy(true);
    try {
      const result = await listWorkflowAgents();
      setDirectory(result.agents);
      setDrafts(result.drafts);
      if (report) await load(origin ?? { report });
    } catch {
      setDirectory([]);
      setError('Could not read available agents. Close and reopen to retry.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="outline" onClick={() => void open()}>
        {report ? 'Review proposal' : 'Agents and proposals'}
      </Button>
      <Modal
        opened={opened}
        onClose={() => {
          if (!busy) setOpened(false);
        }}
        title="Review proposal"
        size="xl"
      >
        <Stack>
          {!directory ? (
            <Text role="status">Loading agents…</Text>
          ) : (
            <>
              <NativeSelect
                label="Target repository"
                value={destination}
                disabled={busy}
                data={[
                  ...(!selected
                    ? [
                        {
                          value: destination,
                          label: destination + ' · unavailable',
                        },
                      ]
                    : []),
                  ...directory.map(({ repo }) => repo),
                ]}
                onChange={(e) => {
                  setDestination(e.currentTarget.value);
                  setImplement(new Set());
                  resetApproval();
                }}
              />
              {selected && (
                <details open={!draft}>
                  <summary>Available agents</summary>
                  <Stack gap="xs" mt="sm">
                    {selected.agents.map((choice) => (
                      <div key={choice.name}>
                        <Text fw={600}>
                          {choice.name} ·{' '}
                          {choice.labels.join(', ') || 'No GitHub label'}
                        </Text>
                        <Text size="sm">{choice.description}</Text>
                      </div>
                    ))}
                  </Stack>
                </details>
              )}
              {!draft ? (
                <>
                  {drafts.length > 0 && (
                    <>
                      <Text fw={600}>Saved drafts</Text>
                      {drafts.map((item) => (
                        <Button
                          key={item.id}
                          variant="subtle"
                          disabled={busy}
                          onClick={() => void load({ id: item.id })}
                        >
                          Resume {item.title} · {item.repo}
                        </Button>
                      ))}
                    </>
                  )}
                  <Textarea
                    disabled={busy}
                    label="Planner report (JSON)"
                    description="Paste a version 1 proposal. Loading it starts no work."
                    autosize
                    minRows={5}
                    maxRows={10}
                    value={source}
                    onChange={(e) => setSource(e.currentTarget.value)}
                  />
                  <Button
                    disabled={busy || !source.trim()}
                    onClick={() => void load()}
                  >
                    Preview proposal
                  </Button>
                </>
              ) : (
                <>
                  <Text fw={600}>{draft.title}</Text>
                  {draft.assumptions.map((text, i) => (
                    <Text key={'a' + i}>Assumption · {text}</Text>
                  ))}
                  {draft.questions.map((text, i) => (
                    <Text key={'q' + i}>Question · {text}</Text>
                  ))}
                  <Text size="sm">
                    Review each instruction and dependency. Reports are the
                    default. Implementation can change code and open a pull
                    request.
                  </Text>
                  {draft.tasks.map((task) => {
                    const options =
                      selected?.agents.map((choice) => choice.name) ?? [];
                    const inUse = draft.tasks.some((other) =>
                      other.needs.includes(task.key),
                    );
                    return (
                      <Stack key={task.key} gap="xs">
                        <Group justify="space-between">
                          <Text fw={600}>{task.key}</Text>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || inUse || draft.tasks.length === 1}
                            onClick={() => {
                              assign(task.key, false);
                              setDraft({
                                ...draft,
                                tasks: draft.tasks.filter(
                                  (other) => other.key !== task.key,
                                ),
                              });
                            }}
                          >
                            Remove {task.key}
                          </Button>
                        </Group>
                        {inUse && (
                          <Text size="xs">
                            Remove dependencies on this task before deleting it.
                          </Text>
                        )}
                        <TextInput
                          disabled={busy}
                          label={'Title · ' + task.key}
                          value={task.title}
                          onChange={(e) =>
                            change(task.key, { title: e.currentTarget.value })
                          }
                        />
                        <Textarea
                          disabled={busy}
                          label={'Instructions · ' + task.key}
                          autosize
                          value={task.description}
                          onChange={(e) =>
                            change(task.key, {
                              description: e.currentTarget.value,
                            })
                          }
                        />
                        <Textarea
                          disabled={busy}
                          label={'Acceptance checks · ' + task.key}
                          autosize
                          value={task.acceptance.join('\n')}
                          onChange={(e) =>
                            change(task.key, {
                              acceptance: e.currentTarget.value.split('\n'),
                            })
                          }
                        />
                        <MultiSelect
                          disabled={busy}
                          label={'Prerequisites · ' + task.key}
                          data={[
                            ...new Set([
                              ...task.needs,
                              ...draft.tasks
                                .map((t) => t.key)
                                .filter((key) => key !== task.key),
                            ]),
                          ]}
                          value={task.needs}
                          onChange={(needs) => change(task.key, { needs })}
                        />
                        <NativeSelect
                          disabled={busy}
                          label={'Agent · ' + task.key}
                          value={task.agent}
                          data={[
                            ...(!options.includes(task.agent)
                              ? [
                                  {
                                    value: task.agent,
                                    label: task.agent + ' · unavailable',
                                  },
                                ]
                              : []),
                            ...options,
                          ]}
                          onChange={(e) => {
                            change(task.key, { agent: e.currentTarget.value });
                            assign(task.key, false);
                          }}
                        />
                        {!isDispatchPipeline(task.agent) && (
                          <Text size="sm">
                            {
                              selected?.agents.find(
                                (choice) => choice.name === task.agent,
                              )?.description
                            }{' '}
                            · Custom agents may use tools and make changes
                            allowed by their profile, even when returning a
                            report.
                          </Text>
                        )}
                        {isDispatchPipeline(task.agent) && (
                          <Checkbox
                            disabled={busy}
                            label={'Authorize implementation · ' + task.key}
                            checked={implement.has(task.key)}
                            onChange={(e) =>
                              assign(task.key, e.currentTarget.checked)
                            }
                          />
                        )}
                      </Stack>
                    );
                  })}
                  {preview && <DependencyGraph plan={preview} />}
                  {invalid && <Text role="alert">{invalid}</Text>}
                  {notice && <Text role="status">{notice}</Text>}
                  <Group justify="space-between">
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setDraft(undefined);
                        setError('');
                      }}
                    >
                      Back to report
                    </Button>
                    <Button
                      disabled={busy || !selected}
                      variant="outline"
                      onClick={() => void submit('save')}
                    >
                      Save draft
                    </Button>
                    <Button
                      disabled={busy || !preview}
                      loading={busy}
                      onClick={() => void submit('approve')}
                    >
                      Approve and start
                    </Button>
                  </Group>
                </>
              )}
            </>
          )}
          {error && <Text role="alert">{error}</Text>}
        </Stack>
      </Modal>
    </>
  );
}
