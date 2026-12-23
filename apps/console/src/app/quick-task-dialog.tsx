'use client';

import {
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
  Select,
  Stack,
  Text,
  Textarea,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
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
import {
  type AgentPipeline,
  repoDisplayName,
  repoKey,
  supportedAgentPipelines,
  type WatchedRepo,
} from '../lib/watched-repo';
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

const PIPELINE_OPTIONS: { value: AgentPipeline; label: string }[] = [
  { value: 'claude', label: 'claude' },
  { value: 'codex', label: 'codex' },
  { value: 'opencode', label: 'opencode' },
  { value: 'agy', label: 'agy' },
];

const emptySourceContext = (): QuickTaskSourceContext => ({
  route: '',
  identities: '',
  capturedAt: '',
});

/** Coarse lifecycle label shown once the created issue has orchestrator
 * state. `@agent-lcars/work/derive`'s `deriveItemState` is the fleet's one
 * running/parked/done vocabulary for a task+runs shape, but it keys off
 * `task.closedAt`/`consecutiveLost` - fields a GitHub-anchored
 * `AuthoritativeTaskState` never carries (see its own doc comment) - so
 * reusing it here isn't possible without generalizing that module, which is
 * out of scope. This is the smallest adapter over the two fields Quick
 * Task's badge actually has: `activeRunId` and `runs`. `canceled` and
 * `lost` both fold into `parked` - this badge has no dedicated "canceled"
 * state, and both already mean "not currently being worked". */
interface QuickTaskSubmission {
  workId: string;
  requestId: string;
  evidenceId?: string;
  repository: { owner: string; name: string };
  pipeline: AgentPipeline;
  priority: QueuePriority;
  fallbackPipelines?: AgentPipeline[];
  deliverable?: 'report';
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

/**
 * Creates a native Work item from Developer and dispatches it through
 * the canonical Work API.
 *
 * A centered Modal rather than a Popover: an autosizing Popover grows and
 * shifts position as its content grows, so pasting a long description made
 * the whole dropdown jump around under the cursor - see #2773. A centered
 * Modal does not have that jump problem, so it does not need to be
 * full-screen - see #267.
 */
export function QuickTaskDialog({
  watchedRepos,
  initialRepoKey,
  activation,
  onReady,
}: {
  /** Passed down from the server component that already resolved
   * getWatchedRepos() - this is a client component, and AGENT_LCARS_
   * WATCHED_REPOS is a server-only env var, unreachable from browser code. */
  watchedRepos: WatchedRepo[];
  /** Canonical owner/name identity for the repository already selected by
   * the surrounding page. The picker falls back to the first watched repo
   * only when that identity is absent or no longer configured. */
  initialRepoKey?: string;
  /** Canonical identity already resolved by a detail page. It is folded into
   * the issue's auto-captured source context; browser code never guesses
   * PR/run identity from unrelated hidden page data. */
  /** Omitted on Work home, where the form lives directly in the page. */
  activation?: QuickTaskActivation;
  onReady?: () => void;
}) {
  const inline = activation === undefined;
  const [sending, setSending] = useState(false);
  const [opened, setOpened] = useState(false);
  const [description, setDescription] = useState('');
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [source, setSource] =
    useState<QuickTaskSourceContext>(emptySourceContext);
  const [repoIndex, setRepoIndex] = useState(() => {
    const index = watchedRepos.findIndex(
      (repo) => repoKey(repo) === initialRepoKey,
    );
    return String(index >= 0 ? index : 0);
  });
  const [pipeline, setPipeline] = useState<AgentPipeline>('claude');
  const [priority, setPriority] = useState<QueuePriority>('normal');
  const [fallbackPipelines, setFallbackPipelines] = useState<AgentPipeline[]>(
    [],
  );
  const [fileGithubIssue, setFileGithubIssue] = useState(false);
  const [readOnlyReport, setReadOnlyReport] = useState(false);
  const submitInFlightRef = useRef(false);

  // The modal is closed during hydration, so applying browser-local defaults
  // in an effect is SSR-safe without flashing a different visible selection.
  // Stable owner/name identity is persisted instead of the array index so a
  // watched-repository reorder cannot silently select the wrong repository.
  useEffect(() => {
    const remembered = readQuickTaskPreferences();
    const initialIndex = watchedRepos.findIndex(
      (repo) => repoKey(repo) === initialRepoKey,
    );
    const rememberedIndex = watchedRepos.findIndex(
      (repo) => repoKey(repo) === remembered.repoKey,
    );
    const nextIndex = initialIndex >= 0 ? initialIndex : rememberedIndex;
    const resolvedIndex = nextIndex >= 0 ? nextIndex : 0;
    const nextRepo = watchedRepos[resolvedIndex];
    const nextPipelines = nextRepo ? supportedAgentPipelines(nextRepo) : [];

    setRepoIndex(String(resolvedIndex));
    setPipeline(
      remembered.pipeline && nextPipelines.includes(remembered.pipeline)
        ? remembered.pipeline
        : (nextPipelines[0] ?? 'claude'),
    );
  }, [initialRepoKey, watchedRepos]);

  const selectedRepo = watchedRepos[Number(repoIndex)];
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
        { description, screenshot: '', source },
        {
          owner: selectedRepo.owner,
          name: selectedRepo.name,
        },
      )
    : '';
  const issueTitle = deriveQuickTaskTitle(description);
  const lowInformationGuidance = lowInformationQuickTaskGuidance(description);

  const close = () => setOpened(false);

  const open = () => {
    if (!activation) return;
    submitInFlightRef.current = false;
    // Preserve a draft when the modal is merely closed and reopened. A new
    // source snapshot is captured after each successful submission, when
    // handleCreate clears capturedAt along with the rest of the draft.
    if (!source.capturedAt) {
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
  useEffect(() => openForActivation(), [activation]);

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
  ): void {
    notifications.update({
      id: submissionNotificationId(request),
      message: (
        <Stack gap={6}>
          <Text size="sm">{message}</Text>
          <Button
            size="compact-xs"
            variant="light"
            onClick={() => {
              notifications.update(pendingNotification(request));
              launchSubmission(request);
            }}
          >
            Retry
          </Button>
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

  async function settleSubmission(request: QuickTaskSubmission): Promise<void> {
    try {
      const [error] = request.file
        ? await (async () => {
            // The tracking-issue choice runs after creation in this browser;
            // the strict evidence intent rejects it as an unknown key.
            const {
              file,
              fileGithubIssue: _fileGithubIssue,
              ...intent
            } = request;
            if (!file) throw new Error('Work evidence is unavailable');
            const form = new FormData();
            form.set('intent', JSON.stringify(intent));
            form.set('evidence', file);
            return createItemWithEvidence(form);
          })()
        : await (async () => {
            return createItem({
              id: request.workId,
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
          })();
      if (error) throw new Error(error.message);
      const issueNote = request.fileGithubIssue
        ? await fileTrackingIssue(request)
        : undefined;
      notifications.update({
        id: submissionNotificationId(request),
        message: (
          <Stack gap={2}>
            <Text
              component="a"
              href={
                inline
                  ? '/work?' +
                    new URLSearchParams({
                      focus: request.workId,
                      repo:
                        request.repository.owner +
                        '/' +
                        request.repository.name,
                    })
                  : itemHref({ workId: request.workId })
              }
              c="inherit"
            >
              Open work item → {deriveQuickTaskTitle(request.description)}
            </Text>
            <Text size="xs">
              {request.repository.owner}/{request.repository.name} ·{' '}
              {request.pipeline}
            </Text>
            {issueNote}
          </Stack>
        ),
        color: 'green',
        loading: false,
        autoClose: false,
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

  function launchSubmission(request: QuickTaskSubmission): void {
    startTransition(async () => {
      try {
        await settleSubmission(request);
      } finally {
        if (inline) {
          submitInFlightRef.current = false;
          setSending(false);
        }
      }
    });
  }

  /** Ctrl+Enter (Cmd+Enter on Mac) submits from the description, mirroring
   * the "Create work item" button click. `handleCreate` already guards
   * against an empty description, a missing repo/pipeline, and a submission
   * already in flight, so this reuses that same guard rather than
   * duplicating the button's `disabled` logic. */
  const handleSubmitShortcut = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      handleCreate();
    }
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
      ...(readOnlyReport ? { deliverable: 'report' } : {}),
      description,
      source: inline
        ? captureQuickTaskSource(window.location, [], new Date())
        : source,
      ...(screenshot ? { file: screenshot } : {}),
      ...(fileGithubIssue && !readOnlyReport ? { fileGithubIssue: true } : {}),
    };
    if (inline) setSending(true);
    setDescription('');
    setPriority('normal');
    setFallbackPipelines([]);
    setReadOnlyReport(false);
    setScreenshot(null);
    setFileGithubIssue(false);
    setSource(emptySourceContext());
    close();
    notifications.show(pendingNotification(request));
    launchSubmission(request);
  };

  const options = (
    <>
      {' '}
      {pipelineOptions.length > 1 && (
        <details className="lcars-disclosure">
          <summary className="lcars-disclosure__summary">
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
      <QuickTaskScreenshotField
        value={screenshot ?? undefined}
        onChange={(file) => setScreenshot(file ?? null)}
      />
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
  const content = (
    <Stack gap="sm">
      <Textarea
        label={inline ? 'Goal' : 'Description'}
        data-autofocus={!inline || undefined}
        value={description}
        onChange={(e) => {
          setDescription(e.currentTarget.value);
        }}
        onKeyDown={handleSubmitShortcut}
        placeholder="What should change, or what do you need to know?"
        autosize
        minRows={inline ? 6 : 5}
      />
      {lowInformationGuidance && (
        <Text size="xs" c="orange" role="status">
          {lowInformationGuidance} You can still file this task as-is.
        </Text>
      )}
      <Checkbox
        label="Read-only report"
        description="Return findings in Work without changing the repository."
        checked={readOnlyReport}
        onChange={(e) => {
          const checked = e.currentTarget.checked;
          setReadOnlyReport(checked);
          if (checked) {
            setFileGithubIssue(false);
          }
        }}
      />
      <div className={inline ? 'composer-settings' : 'dialog-settings'}>
        {' '}
        {watchedRepos.length === 1 && selectedRepo && (
          <Text size="sm">Repo · {repoKey(selectedRepo)}</Text>
        )}
        {watchedRepos.length > 1 && (
          <Select
            label="Repo"
            data={watchedRepos.map((repo, i) => ({
              value: String(i),
              label: repoDisplayName(repo),
            }))}
            value={repoIndex}
            onChange={(value) => {
              const nextIndex = value ?? '0';
              const nextRepo = watchedRepos[Number(nextIndex)];
              const nextPipelines = nextRepo
                ? supportedAgentPipelines(nextRepo)
                : [];
              const nextPipeline = nextPipelines.includes(pipeline)
                ? pipeline
                : nextPipelines[0];
              setRepoIndex(nextIndex);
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
          data={QUEUE_PRIORITIES.map((value) => ({ value, label: value }))}
          value={priority}
          onChange={(event) =>
            setPriority(event.currentTarget.value as QueuePriority)
          }
        />
      </div>
      {inline ? (
        <details className="lcars-disclosure">
          <summary className="lcars-disclosure__summary">
            Attach a screenshot, track an issue or choose fallback agents
          </summary>
          <Stack gap="md" py="sm">
            {options}
          </Stack>
        </details>
      ) : (
        options
      )}
      <Group justify="flex-end">
        <Button
          loading={sending}
          disabled={
            !description.trim() || !selectedRepo || pipelineOptions.length === 0
          }
          onClick={handleCreate}
        >
          {inline
            ? readOnlyReport
              ? 'Request report'
              : 'Start work'
            : 'Create work item'}
        </Button>
      </Group>
      {!inline && description.trim() && (
        <Paper withBorder p="sm" data-testid="quick-task-preview">
          <Stack gap="xs">
            <Text fw={700} size="sm">
              Work item preview
            </Text>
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
              Source context and attached evidence are delivered with the work
              item so the assigned agent can inspect them.
            </Text>
          </Stack>
        </Paper>
      )}
    </Stack>
  );
  if (inline) return content;
  return (
    <Modal
      opened={opened}
      onClose={close}
      title="Create work item"
      size="lg"
      closeButtonProps={{ 'aria-label': 'Close' }}
    >
      {content}
    </Modal>
  );
}
