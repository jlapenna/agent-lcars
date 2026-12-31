'use client';

import {
  DISPATCH_PIPELINES,
  QUEUE_PRIORITIES,
  type QueuePriority,
} from '@agent-lcars/dispatch-contracts';
import { ulid } from '@agent-lcars/work';
import {
  Box,
  Button,
  Checkbox,
  Group,
  Modal,
  NativeSelect,
  Paper,
  Radio,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
  useMatches,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useRouter } from 'next/navigation';
import {
  type RefObject,
  startTransition,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';

import { itemHref } from '../lib/item-href';
import {
  captureQuickTaskSource,
  composeQuickTaskIssueBody,
  deriveQuickTaskTitle,
  lowInformationQuickTaskGuidance,
  type QuickTaskSourceContext,
  type QuickTaskSourceIdentity,
} from '../lib/quick-task-evidence';
import { QUICK_TASK_EVIDENCE_MAX_AGE_MS } from '../lib/quick-task-evidence-contract';
import {
  type AgentPipeline,
  repoDisplayName,
  repoKey,
  supportedAgentPipelines,
  type WatchedRepo,
} from '../lib/watched-repo';
import { formatStartTime } from './format';
import { ReplyContext } from './item/reply-context';
import { NewSessionCheckbox } from './new-session-checkbox';
import {
  readQuickTaskPreferences,
  writeQuickTaskPreferences,
} from './quick-task-preferences';
import { QuickTaskScreenshotField } from './quick-task-screenshot-field';
import { createRandomId } from './random-id';
import { showErrorToast } from './show-error-toast';
import {
  createItem,
  createItemWithEvidence,
  createTrackingIssue,
} from './work/actions';

const PIPELINE_OPTIONS: { value: AgentPipeline; label: string }[] =
  DISPATCH_PIPELINES.map((pipeline) => ({ value: pipeline, label: pipeline }));

const emptySourceContext = (): QuickTaskSourceContext => ({
  route: '',
  identities: '',
  capturedAt: '',
});

interface QuickTaskSubmission {
  workId: string;
  requestId: string;
  evidenceId?: string;
  repository: { owner: string; name: string };
  pipeline: AgentPipeline;
  priority: QueuePriority;
  fallbackPipelines?: AgentPipeline[];
  deliverable?: 'report' | 'draft-pull-request';
  /** Canonical UTC; omitted starts now. */
  startAt?: string;
  description: string;
  source: QuickTaskSourceContext;
  file?: File;
  fileGithubIssue?: boolean;
}

export interface QuickTaskActivation {
  pathname: string;
  search: string;
  identities: QuickTaskSourceIdentity[];
  capturedAt: string;
}

export interface QuickTaskFollowUp {
  context: { title: string; message?: string };
  sourceHref: string;
  /** Reuse the owning reply path; false keeps the draft open on refusal. */
  continueTask?: (text: string, fresh: boolean) => Promise<boolean>;
  /** Continuing must wait; a separate task need not. */
  continueBlocked?: boolean;
  /** Why continuing waits, with any way to recover. */
  continueNotice?: React.ReactNode;
  /** Owned above a round's dialog so a live round update cannot discard it. */
  draft?: { text: string; onChange: (text: string) => void };
}

/**
 * Creates a native Work item from Developer and dispatches it through
 * the canonical Work API.
 *
 * A Modal rather than a Popover: an autosizing Popover grows and shifts
 * position as its content grows, so pasting a long description made the
 * whole dropdown jump around under the cursor - see #2773. New work takes
 * the full view so creation has room to grow; a follow-up stays centered
 * over the task it continues.
 */
export function QuickTaskDialog({
  watchedRepos,
  initialRepoKey,
  initialDescription,
  activation,
  openInWorkspace,
  onReady,
  followUp,
  recovery,
  returnFocusTarget,
}: {
  /** Passed down from the server component that already resolved
   * getWatchedRepos() - this is a client component, and AGENT_LCARS_
   * WATCHED_REPOS is a server-only env var, unreachable from browser code. */
  watchedRepos: WatchedRepo[];
  /** Canonical owner/name identity for the repository already selected by
   * the surrounding page. The picker falls back to the first watched repo
   * only when that identity is absent or no longer configured. */
  initialRepoKey?: string;
  initialDescription?: string;
  activation: QuickTaskActivation;
  openInWorkspace?: boolean;
  onReady?: () => void;
  followUp?: QuickTaskFollowUp;
  /** A refused submission owns its own editor, independent of later drafts. */
  recovery?: { request: QuickTaskSubmission; localStart: string };
  returnFocusTarget?: RefObject<HTMLElement | null>;
}) {
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const original = recovery?.request;
  const [localDescription, setLocalDescription] = useState(
    original?.description ?? '',
  );
  const description = followUp?.draft?.text ?? localDescription;
  const setDescription = followUp?.draft?.onChange ?? setLocalDescription;
  const [screenshot, setScreenshot] = useState<File | null>(
    original?.file ?? null,
  );
  const [source, setSource] = useState<QuickTaskSourceContext>(
    original?.source ?? emptySourceContext,
  );
  const [targetKey, setTargetKey] = useState(() =>
    original
      ? repoKey(original.repository)
      : (initialRepoKey ?? (watchedRepos[0] && repoKey(watchedRepos[0]))),
  );
  const initialized = useRef<{ scope?: string } | null>(null);
  const [pipeline, setPipeline] = useState<AgentPipeline>(
    original?.pipeline ?? 'claude',
  );
  const [priority, setPriority] = useState<QueuePriority>(
    original?.priority ?? 'normal',
  );
  const [fallbackPipelines, setFallbackPipelines] = useState<AgentPipeline[]>(
    original?.fallbackPipelines ?? [],
  );
  const [fileGithubIssue, setFileGithubIssue] = useState(
    original?.fileGithubIssue ?? false,
  );
  const [readOnlyReport, setReadOnlyReport] = useState(
    original?.deliverable === 'report',
  );
  const [draftPullRequest, setDraftPullRequest] = useState(
    original?.deliverable === 'draft-pull-request',
  );
  /** `datetime-local` value in the browser's time zone; empty starts now. */
  const [startAt, setStartAt] = useState(recovery?.localStart ?? '');
  const startAtRef = useRef<HTMLInputElement>(null);
  const [separateTask, setSeparateTask] = useState(!followUp?.continueTask);
  const [fresh, setFresh] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const submitInFlightRef = useRef(false);
  const continueInFlightRef = useRef(false);
  const continuingTask = !!followUp?.continueTask && !separateTask;
  const requestDescription = followUp
    ? description.trim() +
      '\n\nFollow-up to [original task](' +
      new URL(followUp.sourceHref, window.location.origin).href +
      ')'
    : description;

  // Live updates replace the watched list. Apply URL and browser defaults
  // only on entry to a scope, never over a draft's explicit target or agent.
  useEffect(() => {
    if (original) return;
    if (initialized.current && initialized.current.scope === initialRepoKey)
      return;
    const remembered = readQuickTaskPreferences();
    const repo =
      watchedRepos.find((item) => repoKey(item) === initialRepoKey) ??
      watchedRepos.find((item) => repoKey(item) === remembered.repoKey) ??
      watchedRepos[0];
    if (!repo) return;
    initialized.current = { scope: initialRepoKey };
    setTargetKey(repoKey(repo));
    const pipelines = supportedAgentPipelines(repo);
    setPipeline(
      remembered.pipeline && pipelines.includes(remembered.pipeline)
        ? remembered.pipeline
        : (pipelines[0] ?? 'claude'),
    );
  }, [initialRepoKey, watchedRepos, original]);

  const selectedRepo = watchedRepos.find((repo) => repoKey(repo) === targetKey);
  const supportedPipelines = selectedRepo
    ? supportedAgentPipelines(selectedRepo)
    : [];
  const pipelineOptions = PIPELINE_OPTIONS.filter((option) =>
    supportedPipelines.includes(option.value),
  );
  const effectivePipeline = supportedPipelines.includes(pipeline)
    ? pipeline
    : supportedPipelines[0];

  const issueBody = selectedRepo
    ? composeQuickTaskIssueBody(
        { description: requestDescription, screenshot: '', source },
        {
          owner: selectedRepo.owner,
          name: selectedRepo.name,
        },
      )
    : '';
  const issueTitle = deriveQuickTaskTitle(description);
  const lowInformationGuidance = lowInformationQuickTaskGuidance(description);

  const close = () => {
    if (!continueInFlightRef.current) setOpened(false);
  };

  const open = () => {
    if (continueInFlightRef.current) return;
    submitInFlightRef.current = false;
    // Preserve a draft when the modal is merely closed and reopened. A new
    // source snapshot is captured after each successful submission, when
    // handleCreate clears capturedAt along with the rest of the draft.
    if (!source.capturedAt) {
      if (initialDescription) setDescription(initialDescription);
      setSource(
        captureQuickTaskSource(
          {
            pathname: activation.pathname,
            search: activation.search,
          },
          activation.identities,
          new Date(activation.capturedAt),
        ),
      );
    }
    setOpened(true);
  };

  // Capture source through the existing open path after first lazy activation.
  // Retain this instance across dismiss/reopen so drafts and retries survive.
  const openForActivation = useEffectEvent(() => {
    open();
    onReady?.();
  });
  useEffect(() => {
    if (!recovery) openForActivation();
  }, [activation, recovery]);

  const submissionNotificationId = (request: QuickTaskSubmission) =>
    `quick-task:${request.requestId}`;

  const pendingNotification = (request: QuickTaskSubmission) => ({
    id: submissionNotificationId(request),
    message: 'Creating work item…',
    loading: true,
    autoClose: false as const,
    withCloseButton: false,
  });

  function showSubmissionFailure(
    request: QuickTaskSubmission,
    message: string,
    action: 'Retry' | 'Edit draft' | 'Start now' = 'Retry',
  ): void {
    let used = false;
    notifications.update({
      id: submissionNotificationId(request),
      message: (
        <Stack gap={6}>
          <Text size="sm">{message}</Text>
          {action === 'Edit draft' ? (
            <QuickTaskDialog
              watchedRepos={watchedRepos}
              activation={activation}
              openInWorkspace={openInWorkspace}
              recovery={{ request, localStart: request.startAt ? startAt : '' }}
            />
          ) : (
            <Button
              size="compact-xs"
              variant="light"
              onClick={() => {
                if (used) return;
                used = true;
                notifications.update(pendingNotification(request));
                const { startAt: _start, ...immediate } = request;
                launchSubmission(
                  action === 'Start now' ? immediate : request,
                  action === 'Retry',
                );
              }}
            >
              {action}
            </Button>
          )}
        </Stack>
      ),
      color: 'red',
      loading: false,
      autoClose: false,
      withCloseButton: true,
    });
  }

  /** Runs once the Work item exists. A failure here must not fail (or
   * re-run) the submission: the item is already minted and a Retry would file
   * a duplicate issue, so it is reported inline instead. */
  async function fileTrackingIssue(request: QuickTaskSubmission) {
    try {
      const [error, issue] = await createTrackingIssue({
        workId: request.workId,
        repository: request.repository,
        title: deriveQuickTaskTitle(request.description),
        body: composeQuickTaskIssueBody(
          {
            description: request.description,
            screenshot: '',
            source: request.source,
          },
          request.repository,
        ),
      });
      if (error || !issue) {
        throw new Error(error?.message ?? 'No issue was returned');
      }
      return (
        <Text component="a" href={issue.url} c="inherit" size="sm">
          GitHub issue #{issue.number} filed
        </Text>
      );
    } catch (error) {
      return (
        <Text size="sm" c="red">
          GitHub issue not filed:{' '}
          {error instanceof Error ? error.message : 'unexpected failure'}
        </Text>
      );
    }
  }

  async function settleSubmission(
    request: QuickTaskSubmission,
    uncertain: boolean,
  ): Promise<void> {
    try {
      let error:
        { code?: string; message: string; data?: unknown } | null | undefined;
      if (request.file) {
        // The tracking-issue choice runs after creation in this browser;
        // the strict evidence intent rejects it as an unknown key.
        const { file, fileGithubIssue: _fileGithubIssue, ...intent } = request;
        const form = new FormData();
        form.set('intent', JSON.stringify(intent));
        form.set('evidence', file);
        [error] = await createItemWithEvidence(form);
      } else {
        [error] = await createItem({
          id: request.workId,
          ...(request.startAt === undefined
            ? {}
            : { startAt: request.startAt }),
          spec: {
            title: deriveQuickTaskTitle(request.description),
            pipeline: request.pipeline,
            priority: request.priority,
            ...(request.fallbackPipelines === undefined
              ? {}
              : { fallbackPipelines: request.fallbackPipelines }),
            ...(request.deliverable === undefined
              ? {}
              : { deliverable: request.deliverable }),
            description: composeQuickTaskIssueBody(
              {
                description: request.description,
                screenshot: '',
                source: request.source,
              },
              request.repository,
            ),
            target: {
              repo: `${request.repository.owner}/${request.repository.name}`,
            },
          },
        });
      }
      if (error) {
        // A refusal on a retry cannot rule out an earlier successful mint.
        const expired =
          request.startAt &&
          error.code === 'BAD_REQUEST' &&
          error.data &&
          typeof error.data === 'object' &&
          'reason' in error.data &&
          error.data.reason === 'START_PASSED';
        const refused =
          error.code === 'BAD_REQUEST' ||
          error.code === 'FORBIDDEN' ||
          error.code === 'UNAUTHORIZED' ||
          error.code === 'CONFLICT';
        showSubmissionFailure(
          request,
          error.message,
          uncertain || !refused
            ? 'Retry'
            : expired
              ? 'Start now'
              : 'Edit draft',
        );
        return;
      }
      const destination = openInWorkspace
        ? '/work?' +
          new URLSearchParams({
            focus: request.workId,
            repo: repoKey(request.repository),
          })
        : itemHref({ workId: request.workId });
      if (
        openInWorkspace &&
        window.location.pathname === activation.pathname &&
        window.location.search === activation.search
      )
        router.push(destination);
      const issueNote = request.fileGithubIssue
        ? await fileTrackingIssue(request)
        : undefined;
      notifications.update({
        id: submissionNotificationId(request),
        message: (
          <Stack gap={2}>
            <Text component="a" href={destination} c="inherit">
              Open work item → {deriveQuickTaskTitle(request.description)}
            </Text>
            <Text size="xs">
              {request.repository.owner}/{request.repository.name} ·{' '}
              {request.pipeline}
              {request.startAt &&
                ` · Starts ${formatStartTime(request.startAt)}`}
            </Text>
            {issueNote}
          </Stack>
        ),
        color: 'green',
        loading: false,
        autoClose: openInWorkspace && !issueNote ? 3500 : false,
        withCloseButton: true,
      });
    } catch (error) {
      showSubmissionFailure(
        request,
        error instanceof Error
          ? error.message
          : 'Work item submission failed unexpectedly',
      );
    }
  }

  function launchSubmission(
    request: QuickTaskSubmission,
    uncertain = false,
  ): void {
    startTransition(() => settleSubmission(request, uncertain));
  }

  /** Ctrl+Enter (Cmd+Enter on Mac) submits from the description, mirroring
   * the primary submit button click. `handleCreate` already guards
   * against an empty description, a missing repo/pipeline, and a submission
   * already in flight, so this reuses that same guard rather than
   * duplicating the button's `disabled` logic. */
  const handleSubmitShortcut = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const handleSubmit = () => {
    if (!continuingTask) {
      handleCreate();
      return;
    }
    const text = description.trim();
    if (
      !text ||
      screenshot ||
      continueInFlightRef.current ||
      !followUp?.continueTask ||
      followUp.continueBlocked
    )
      return;
    continueInFlightRef.current = true;
    setContinuing(true);
    const continueTask = followUp.continueTask;
    startTransition(async () => {
      try {
        if (await continueTask(text, fresh)) {
          resetDraft();
          setOpened(false);
        }
      } catch (error) {
        showErrorToast(
          error instanceof Error
            ? error.message
            : 'Could not continue this task',
        );
      } finally {
        continueInFlightRef.current = false;
        setContinuing(false);
      }
    });
  };

  const resetDraft = () => {
    setDescription('');
    setPriority('normal');
    setFallbackPipelines([]);
    setReadOnlyReport(false);
    setDraftPullRequest(false);
    setStartAt('');
    setFresh(false);
    setSeparateTask(!followUp?.continueTask);
    setScreenshot(null);
    setFileGithubIssue(false);
    setSource(emptySourceContext());
  };

  const handleCreate = () => {
    const trimmed = description.trim();
    if (
      !trimmed ||
      !effectivePipeline ||
      !selectedRepo ||
      submitInFlightRef.current
    ) {
      return;
    }
    // A half-typed date reads as empty, which must not mean "now".
    if (startAtRef.current?.validity.badInput) {
      showErrorToast('Finish the start time, or clear it.');
      return;
    }
    const start = startAt ? new Date(startAt) : undefined;
    if (start && !(start.getTime() > Date.now())) {
      showErrorToast('Choose a start time in the future, or clear it.');
      return;
    }
    if (
      start &&
      screenshot &&
      start.getTime() - Date.now() >= QUICK_TASK_EVIDENCE_MAX_AGE_MS
    ) {
      showErrorToast(
        'A screenshot can be read for 30 days. Choose an earlier start or remove it.',
      );
      return;
    }
    let requestId: string;
    try {
      requestId = createRandomId();
    } catch {
      showErrorToast('This browser cannot generate a work request ID');
      return;
    }
    submitInFlightRef.current = true;
    let evidenceId: string | undefined;
    if (screenshot) {
      try {
        evidenceId = createRandomId();
      } catch {
        submitInFlightRef.current = false;
        showErrorToast('This browser cannot generate a work evidence ID');
        return;
      }
    }
    const request: QuickTaskSubmission = {
      workId: ulid(),
      requestId,
      evidenceId,
      repository: {
        owner: selectedRepo.owner,
        name: selectedRepo.name,
      },
      pipeline: effectivePipeline,
      priority,
      ...(fallbackPipelines.length === 0
        ? {}
        : {
            fallbackPipelines: fallbackPipelines.filter(
              (candidate) =>
                candidate !== effectivePipeline &&
                supportedPipelines.includes(candidate),
            ),
          }),
      ...(readOnlyReport
        ? { deliverable: 'report' }
        : draftPullRequest
          ? { deliverable: 'draft-pull-request' }
          : {}),
      ...(start ? { startAt: start.toISOString() } : {}),
      description: requestDescription,
      source,
      ...(screenshot ? { file: screenshot } : {}),
      ...(fileGithubIssue && !readOnlyReport ? { fileGithubIssue: true } : {}),
    };
    resetDraft();
    close();
    if (original) notifications.hide(submissionNotificationId(original));
    notifications.show(pendingNotification(request));
    launchSubmission(request);
  };

  // There is room for every option from 48em up, so nothing folds there.
  const wide = useMatches({ base: false, sm: true });
  if (original && !opened) {
    return (
      <Button size="compact-xs" variant="light" onClick={open}>
        Edit draft
      </Button>
    );
  }
  const options = (
    <>
      {pipelineOptions.length > 1 && (
        <details
          className={wide ? undefined : 'lcars-disclosure'}
          open={wide || undefined}
        >
          <summary className="lcars-disclosure__summary" hidden={wide}>
            Fallback agents
          </summary>
          <Checkbox.Group
            label="Allowed fallback order"
            description="Optional. After a provider limit, start a fresh attempt in selection order. Your current grants still apply."
            value={fallbackPipelines.filter(
              (candidate) =>
                candidate !== effectivePipeline &&
                supportedPipelines.includes(candidate),
            )}
            onChange={(values) =>
              setFallbackPipelines(values as AgentPipeline[])
            }
          >
            <Group gap="md" mt="xs">
              {pipelineOptions
                .filter((option) => option.value !== effectivePipeline)
                .map((option) => (
                  <Checkbox
                    key={option.value}
                    value={option.value}
                    label={option.label}
                  />
                ))}
            </Group>
            {fallbackPipelines.length > 0 && (
              <Text size="xs" c="dimmed">
                Order:{' '}
                {fallbackPipelines
                  .filter(
                    (candidate) =>
                      candidate !== effectivePipeline &&
                      supportedPipelines.includes(candidate),
                  )
                  .join(' → ')}
              </Text>
            )}
          </Checkbox.Group>
        </details>
      )}
      <Checkbox
        label="File a GitHub issue to track this work"
        description={
          readOnlyReport
            ? 'Read-only reports return findings in Work without a tracking issue.'
            : undefined
        }
        checked={fileGithubIssue && !readOnlyReport}
        disabled={readOnlyReport}
        onChange={(e) => setFileGithubIssue(e.currentTarget.checked)}
      />
    </>
  );
  return (
    <Modal
      opened={opened}
      onClose={close}
      returnFocus={!returnFocusTarget}
      onExitTransitionEnd={
        returnFocusTarget ? () => returnFocusTarget.current?.focus() : undefined
      }
      title={followUp ? 'Follow up' : 'New work'}
      size="lg"
      fullScreen={!followUp}
      classNames={
        followUp
          ? undefined
          : { header: 'lcars-full-dialog', body: 'lcars-full-dialog' }
      }
      closeButtonProps={{ 'aria-label': 'Close' }}
    >
      <Stack gap="sm">
        {followUp && (
          <>
            <Text component="a" href={followUp.sourceHref} fw={600}>
              {followUp.context.title}
            </Text>
            <ReplyContext message={followUp.context.message} />
            {followUp.continueTask && watchedRepos.length > 0 ? (
              <Radio.Group
                aria-label="Follow-up outcome"
                value={separateTask ? 'separate' : 'continue'}
                onChange={(value) => setSeparateTask(value === 'separate')}
              >
                <Stack gap="xs">
                  <Radio
                    value="continue"
                    label="Continue this task"
                    description="Keep the conversation and history in this task."
                    disabled={continuing}
                  />
                  <Radio
                    value="separate"
                    label="Create a separate task"
                    description="Start a distinct goal linked to this task."
                    disabled={continuing}
                  />
                </Stack>
              </Radio.Group>
            ) : (
              <Text size="sm">
                {followUp.continueTask
                  ? 'Continue this task with its conversation and history.'
                  : 'Create a separate task linked to the original.'}
              </Text>
            )}
          </>
        )}
        <Textarea
          label={followUp ? 'What should happen next?' : 'Description'}
          disabled={continuing}
          data-autofocus
          value={description}
          onChange={(e) => {
            setDescription(e.currentTarget.value);
          }}
          onKeyDown={handleSubmitShortcut}
          placeholder={
            readOnlyReport
              ? 'What should the agent investigate? What would help you decide?'
              : 'What should change? How will you know it works?'
          }
          autosize
          minRows={followUp ? 4 : 10}
          maxRows={followUp ? 10 : 24}
        />
        {continuingTask && (
          <>
            {followUp?.continueNotice}
            {screenshot && (
              <Stack gap="xs">
                <Text role="alert" size="sm">
                  Screenshots can only be sent with a separate task. Remove the
                  screenshot to continue this task.
                </Text>
                <Button
                  variant="default"
                  disabled={continuing}
                  onClick={() => setScreenshot(null)}
                >
                  Remove screenshot
                </Button>
              </Stack>
            )}
            <NewSessionCheckbox
              checked={fresh}
              onChange={setFresh}
              disabled={continuing}
            />
          </>
        )}
        {!continuingTask && (
          <>
            {lowInformationGuidance && (
              <Text size="xs" c="orange" role="status">
                {lowInformationGuidance} You can still file this task as-is.
              </Text>
            )}
            <QuickTaskScreenshotField
              value={screenshot ?? undefined}
              onChange={(file) => setScreenshot(file ?? null)}
            />
            <Radio.Group
              aria-label="Outcome"
              value={
                readOnlyReport
                  ? 'report'
                  : draftPullRequest
                    ? 'draft-pull-request'
                    : 'change'
              }
              onChange={(value) => {
                setReadOnlyReport(value === 'report');
                setDraftPullRequest(value === 'draft-pull-request');
                if (value === 'report') setFileGithubIssue(false);
              }}
            >
              <div className="dialog-outcome">
                <Radio
                  value="change"
                  label="Make a change"
                  description="Implement and verify the change."
                />
                <Radio
                  value="draft-pull-request"
                  label="Draft pull request"
                  description="Leave a draft held for you to release."
                />
                <Radio
                  value="report"
                  label="Read-only report"
                  description="Return findings here without edits."
                />
              </div>
            </Radio.Group>
            <div className="dialog-settings">
              {watchedRepos.length === 1 && selectedRepo && (
                <Text size="sm">Repo · {repoKey(selectedRepo)}</Text>
              )}
              {(watchedRepos.length > 1 || !selectedRepo) && (
                <Select
                  label="Repo"
                  data={watchedRepos.map((repo) => ({
                    value: repoKey(repo),
                    label: repoDisplayName(repo),
                  }))}
                  value={selectedRepo ? targetKey : null}
                  placeholder="Choose a repository"
                  onChange={(value) => {
                    const nextRepo = watchedRepos.find(
                      (repo) => repoKey(repo) === value,
                    );
                    if (!nextRepo) return;
                    const nextPipelines = supportedAgentPipelines(nextRepo);
                    const nextPipeline = nextPipelines.includes(pipeline)
                      ? pipeline
                      : nextPipelines[0];
                    setTargetKey(repoKey(nextRepo));
                    if (nextPipeline) {
                      setPipeline(nextPipeline);
                      writeQuickTaskPreferences({
                        repoKey: repoKey(nextRepo),
                        pipeline: nextPipeline,
                      });
                    }
                  }}
                  allowDeselect={false}
                />
              )}
            </div>
            <details
              // React skips an unchanged `open`, so reopen one the user closed
              // before widening: its summary is hidden from here up.
              ref={(node) => {
                if (node && wide) node.open = true;
              }}
              className={wide ? undefined : 'lcars-disclosure'}
              open={wide || !openInWorkspace || undefined}
            >
              <summary className="lcars-disclosure__summary" hidden={wide}>
                Options · {effectivePipeline} · {priority}
                {startAt && ' · scheduled'}
              </summary>
              <Stack gap="sm">
                <Select
                  label="Agent"
                  data={pipelineOptions}
                  value={effectivePipeline ?? null}
                  onChange={(value) => {
                    const nextPipeline = (value as AgentPipeline) ?? 'claude';
                    setPipeline(nextPipeline);
                    if (selectedRepo) {
                      writeQuickTaskPreferences({
                        repoKey: repoKey(selectedRepo),
                        pipeline: nextPipeline,
                      });
                    }
                  }}
                  allowDeselect={false}
                  disabled={pipelineOptions.length === 0}
                />
                <NativeSelect
                  label="Priority"
                  data={QUEUE_PRIORITIES.map((value) => ({
                    value,
                    label: value,
                  }))}
                  value={priority}
                  onChange={(event) =>
                    setPriority(event.currentTarget.value as QueuePriority)
                  }
                />
                <TextInput
                  ref={startAtRef}
                  type="datetime-local"
                  label="Start at"
                  description="Leave empty to start now. Your local time."
                  value={startAt}
                  onChange={(event) => setStartAt(event.currentTarget.value)}
                />
                {options}
              </Stack>
            </details>
            {description.trim() && (
              <details className="lcars-disclosure">
                <summary className="lcars-disclosure__summary">
                  Preview request
                </summary>
                <Paper withBorder p="sm" data-testid="quick-task-preview">
                  <Stack gap="xs">
                    <Group gap="xs" align="flex-start" wrap="nowrap">
                      <Text fw={600} size="xs">
                        Title
                      </Text>
                      <Text size="xs" data-testid="quick-task-preview-title">
                        {issueTitle}
                      </Text>
                    </Group>
                    <Text fw={600} size="xs">
                      Body
                    </Text>
                    <Box
                      component="pre"
                      data-testid="quick-task-preview-body"
                      m={0}
                      p="xs"
                      style={{
                        fontFamily: 'monospace',
                        fontSize: 'var(--mantine-font-size-xs)',
                        overflowX: 'auto',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {issueBody}
                    </Box>
                    <Text size="xs" c="dimmed">
                      Source context and attached evidence are delivered with
                      the work item so the assigned agent can inspect them.
                    </Text>
                  </Stack>
                </Paper>
              </details>
            )}
          </>
        )}
        <Group justify="flex-end">
          <Button
            disabled={
              continuing ||
              (continuingTask &&
                (screenshot !== null || followUp?.continueBlocked)) ||
              !description.trim() ||
              (!continuingTask &&
                (!selectedRepo || pipelineOptions.length === 0))
            }
            loading={continuing}
            onClick={handleSubmit}
          >
            {followUp
              ? continuingTask
                ? 'Continue task'
                : 'Create task'
              : readOnlyReport
                ? 'Start report'
                : 'Start work'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
