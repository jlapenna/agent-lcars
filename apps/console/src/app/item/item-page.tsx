import type { DeliveryBinding } from '@agent-lcars/orchestrator';
import {
  type HandoffView,
  isSourceManagedWork,
  type ItemTimelineEvent,
  workRepository,
} from '@agent-lcars/work';
import { type ItemView, latestRun } from '@agent-lcars/work/derive';
import { Alert, Badge, Stack, Text } from '@mantine/core';
import type { ReactNode } from 'react';

import { ArtifactList } from '@/components/artifact-list';

import type { ItemAnchor } from '../../lib/item-href';
import { itemTimeline } from '../../lib/item-timeline';
import type { LogicalWork, LogicalWorkState } from '../../lib/logical-work';
import { markdownText } from '../../lib/markdown-preview';
import type { TaskDetailResult } from '../../lib/task-detail';
import {
  replyOptions,
  repoKey,
  type WatchedRepo,
} from '../../lib/watched-repo';
import { PipelineBadge } from '../agent-activity-panel';
import { ConsoleMarkdown } from '../console-markdown';
import { ConsoleWorkspace } from '../console-workspace';
import { IssueSourcePanel } from '../issue-source';
import { ItemOverflowMenu } from '../item-overflow-menu';
import { LOGICAL_WORK_TONE, OpsPanel, StateMark } from '../ops-primitives';
import { GithubDetailReply } from '../task/github-detail-reply';
import { ReviewWait } from '../task/review-wait';
import { RunsSection } from '../task/runs-section';
import { TaskDetailHistory } from '../task/task-detail-history';
import {
  cancelItem,
  redispatchItem,
  replyToWorkItem,
  updateItem,
} from '../work/actions';
import { ReadOnlyAgentInteraction } from '../work/agent-form';
import { DeployStatus } from '../work/deploy-status';
import { EditWork } from '../work/edit-work';
import { WorkSourceEvents } from '../work/event-work-activity';
import { RelatedWork } from '../work/related-work';
import { WorkActions } from '../work/work-actions';
import { AcceptancePanel } from './acceptance-panel';
import { DraftHandoffPanel } from './draft-handoff-panel';
import { ItemHandoff, takeoverAnchor } from './item-handoff';
import {
  ActionItemSummary,
  ProviderRoutingNotice,
  WorkItemSummary,
  WorkProvenance,
  workState,
} from './item-summary';
import { ItemTimeline } from './item-timeline';

const LOGICAL_STATE_LABELS: Record<LogicalWorkState, string> = {
  unavailable: 'Unavailable',
  dispatching: 'dispatching',
  active: 'active',
  'human-needed': 'needs human',
  completed: 'completed',
  anomaly: 'anomaly',
  unknown: 'unknown',
};

type NativeItemDetail = ItemView & {
  timeline?: ItemTimelineEvent[];
  handoff?: HandoffView;
};

function acceptanceDeliveries(runs: ItemView['runs']) {
  const byPr = new Map<string, DeliveryBinding>();
  // Corrections can hand off the same PR again. Keep its latest binding,
  // preferring the merge commit targeted by the workflow step link.
  for (const { delivery } of [...runs].reverse()) {
    if (!delivery) continue;
    const key = delivery.repo.toLowerCase() + '#' + delivery.number;
    const previous = byPr.get(key);
    if (!previous || (!previous.mergeCommit && delivery.mergeCommit))
      byPr.set(key, delivery);
  }
  return [...byPr.values()];
}

export type GithubItemDetail = Extract<TaskDetailResult, { status: 'ok' }>;

/** What an item route loaded. The anchor decides which data exists; the page
 * renders whatever sections that data supports. */
export type ItemDetail =
  | { status: 'error'; message: string }
  | {
      status: 'ok';
      item: NativeItemDetail;
      task?: undefined;
    }
  | { status: 'ok'; task: GithubItemDetail; item?: undefined };

export interface ItemPageProps {
  detail: ItemDetail;
  /** The item's handoff record as the page read it: a GitHub item's, or
   * native Work's with every session's details for an admin. Native Work
   * otherwise shows the one it carries. */
  handoff?: HandoffView;
  /** The admin gate covers both session links and GitHub deployment evidence. */
  canViewSessions: boolean;
  /** Whether the viewer holds `work.operator` (permits edit and cancel). */
  canOperate?: boolean;
  /** Whether the viewer also holds the item's pipeline (permits retry, reply and answering forms). */
  canDispatch?: boolean;
  watchedRepos?: WatchedRepo[];
}

/** Both item routes declare the same frame, so the Work destination stays
 * highlighted, under the same title, while either loads. */
export const ITEM_PAGE = {
  current: 'work',
  title: 'Work item',
  loadingRows: 4,
} as const;

interface Sections {
  summary: ReactNode;
  source?: ReactNode;
  editor?: ReactNode;
  actions?: ReactNode;
  timeline?: ItemTimelineEvent[];
  history?: ItemView;
  audit?: ReactNode;
  runs?: ReactNode;
}

export function nativeItemActions(
  item: ItemView,
  workspace = false,
  watchedRepos: WatchedRepo[] = [],
  canOperate = true,
  canDispatch = canOperate,
) {
  if (!canOperate) {
    return workspace && item.spec.pipeline !== 'goose' ? (
      <ReadOnlyAgentInteraction
        id={item.id}
        runId={latestRun(item.runs)?.runId}
      />
    ) : undefined;
  }
  if (
    isSourceManagedWork({ origin: item.origin, spec: item.spec }) ||
    item.state === 'canceled' ||
    (!canDispatch && item.state === 'done') ||
    ((item.spec.pipeline === 'goose' || item.retryBlocked === 'job') &&
      item.state === 'done')
  ) {
    if (
      workspace &&
      (item.state === 'canceled' || !canDispatch) &&
      item.spec.pipeline !== 'goose'
    )
      return (
        <ReadOnlyAgentInteraction
          id={item.id}
          runId={latestRun(item.runs)?.runId}
        />
      );
    return canDispatch &&
      item.state === 'done' &&
      watchedRepos.some(
        (repo) => repoKey(repo) === workRepository(item.spec),
      ) ? (
      <RelatedWork
        repos={watchedRepos}
        repository={workRepository(item.spec)}
        kind="task"
        id={item.id}
        title={item.spec.title}
        message={latestRun(item.runs)?.result?.message}
      />
    ) : undefined;
  }
  return (
    <WorkActions
      key={item.id}
      workspace={workspace}
      showInteraction
      context={{
        title: item.spec.title,
        message: latestRun(item.runs)?.result?.message,
      }}
      issueBacked={Boolean(item.issue) || item.origin.channel === 'linear'}
      recipe={item.spec.pipeline === 'goose'}
      retryBlocked={item.retryBlocked}
      id={item.id}
      latestRunId={latestRun(item.runs)?.runId}
      state={item.state}
      takesReplies={item.takesReplies}
      cancel={cancelItem}
      {...(canDispatch
        ? { redispatch: redispatchItem, reply: replyToWorkItem }
        : {})}
      watchedRepos={
        canDispatch &&
        watchedRepos.some((repo) => repoKey(repo) === workRepository(item.spec))
          ? watchedRepos
          : []
      }
      repository={workRepository(item.spec)}
    />
  );
}

function nativeSections(
  item: NativeItemDetail,
  watchedRepos: WatchedRepo[],
  canOperate: boolean,
  canDispatch: boolean,
): Sections {
  const sourceManaged = isSourceManagedWork({
    origin: item.origin,
    spec: item.spec,
  });
  const editable =
    !item.issue &&
    !sourceManaged &&
    item.spec.pipeline !== 'goose' &&
    canOperate;
  return {
    summary: (
      <WorkItemSummary
        work={item}
        anchor={{ workId: item.id }}
        linked={false}
      />
    ),
    source: item.issue ? (
      <IssueSourcePanel issue={item.issue} />
    ) : !editable ? (
      <div className="conversation">
        <ConsoleMarkdown hideImages>{item.spec.description}</ConsoleMarkdown>
      </div>
    ) : undefined,
    editor: editable && (
      <EditWork
        id={item.id}
        title={item.spec.title}
        description={item.spec.description}
        running={item.state === 'running'}
        update={updateItem}
      />
    ),
    actions: nativeItemActions(
      item,
      false,
      watchedRepos,
      canOperate,
      canDispatch,
    ),
    timeline: item.timeline ?? [],
    history: item,
  };
}

function logicalProvenance(work: LogicalWork): string {
  return work.provenance.kind === 'authoritative'
    ? `authoritative state rev ${work.provenance.revision ?? 'unknown'}`
    : work.provenance.kind === 'unavailable'
      ? 'authoritative lifecycle state unavailable'
      : 'no authoritative run history';
}

function githubSections(task: GithubItemDetail, isAdmin: boolean): Sections {
  const { work, item, runs, anchorState, spec, history } = task;
  const anchor: ItemAnchor = {
    repo: `${task.repo.owner}/${task.repo.name}`,
    issue: item.number,
  };
  const revision =
    work.provenance.kind === 'authoritative'
      ? work.provenance.revision
      : undefined;
  const open = anchorState === 'open';
  return {
    summary: (
      <ActionItemSummary
        item={item}
        linked={false}
        external={{ href: work.url, label: 'View on GitHub' }}
        state={history ? workState(history) : undefined}
        badges={
          <>
            {(!history ||
              work.state === 'anomaly' ||
              work.state === 'unavailable') && (
              <StateMark
                tone={LOGICAL_WORK_TONE[work.state]}
                data-testid="logical-work-state"
              >
                {LOGICAL_STATE_LABELS[work.state]}
              </StateMark>
            )}
            <Badge variant="outline" color="gray" size="sm">
              {anchorState}
            </Badge>
            {work.selectedPipeline && (
              <PipelineBadge pipeline={work.selectedPipeline} />
            )}
          </>
        }
        meta={
          history ? (
            <WorkProvenance
              work={history}
              anchor={anchor}
              revision={revision}
            />
          ) : (
            logicalProvenance(work)
          )
        }
        menu={<ItemOverflowMenu item={item} />}
      >
        {history && <ProviderRoutingNotice work={history} />}
        {isAdmin && task.mergeCommit && (
          <DeployStatus
            prKey={anchor.repo + '#' + anchor.issue}
            mergeCommit={task.mergeCommit}
          />
        )}
        {work.anomalies.length > 0 && (
          <Stack gap={6} data-testid="logical-work-anomalies">
            {work.anomalies.map((anomaly, index) => (
              <Alert key={index} color="red" variant="light">
                {anomaly.detail}
              </Alert>
            ))}
          </Stack>
        )}
      </ActionItemSummary>
    ),
    source: spec && (
      <div data-testid="work-spec-snapshot" className="item-spec-snapshot">
        <Text size="xs" c="dimmed">
          Dispatch brief snapshot
        </Text>
        <Text size="sm" fw={600}>
          {spec.title}
        </Text>
        <Text size="sm" c="dimmed" lineClamp={3}>
          {markdownText(spec.description)}
        </Text>
      </div>
    ),
    actions:
      open && (item.kind === 'pr' || history) ? (
        <Stack gap="md">
          {item.kind === 'pr' && (
            <ReviewWait repo={anchor.repo} number={item.number} />
          )}
          {history && (
            <GithubDetailReply
              key={`${anchor.repo}#${item.number}`}
              message={latestRun(history.runs)?.result?.message}
              item={item}
            />
          )}
        </Stack>
      ) : undefined,
    timeline: history || runs.length ? itemTimeline(runs, history) : undefined,
    history,
    audit:
      runs.length > 0 ? (
        <RunsSection
          runs={runs}
          anchorPrefix="audit-run"
          title="Run timeline"
        />
      ) : undefined,
    runs:
      runs.length > 0 ? (
        <RunsSection runs={runs} />
      ) : (
        <Text size="sm" c="dimmed" data-testid="no-authoritative-runs">
          No authoritative runs recorded for this task.
        </Text>
      ),
  };
}

/**
 * The one work item page (docs/console-information-architecture.md, "One
 * detail page per thing"). `/work/<id>` and `/task/<owner>/<repo>/<n>` each
 * authorize and load their anchor, then render this. The sections are always
 * in the same order. A section the anchor's data does not support is
 * simply absent.
 */
export function ItemPageContent({
  detail,
  handoff,
  canViewSessions,
  canOperate = true,
  canDispatch = canOperate,
  watchedRepos = [],
}: ItemPageProps) {
  if (detail.status === 'error') {
    return (
      <ConsoleWorkspace variant="detail" ariaLabel="Work item">
        <Text c="dimmed" size="sm" data-testid="item-page-error">
          {detail.message}
        </Text>
      </ConsoleWorkspace>
    );
  }
  const sections = detail.task
    ? githubSections(detail.task, canViewSessions)
    : nativeSections(detail.item, watchedRepos, canOperate, canDispatch);
  const artifactFilter = detail.task
    ? {
        kind: 'github' as const,
        repo: `${detail.task.repo.owner}/${detail.task.repo.name}`,
        issue: detail.task.item.number,
      }
    : { kind: 'work' as const, workId: detail.item.id };
  const source = (
    <>
      {sections.editor}
      {sections.source && <OpsPanel title="Source">{sections.source}</OpsPanel>}
      {sections.history && <WorkSourceEvents item={sections.history} />}
      {sections.timeline && (
        <ItemTimeline
          events={sections.timeline}
          hasConversation={Boolean(sections.history)}
          waitingRunId={
            sections.history?.state === 'parked'
              ? latestRun(sections.history.runs)?.runId
              : undefined
          }
          canViewSessions={canViewSessions}
          recoveryRunId={
            sections.actions &&
            sections.history?.state === 'failed' &&
            (detail.task
              ? replyOptions(detail.task.item).freshAvailable
              : detail.item.spec.pipeline !== 'goose')
              ? latestRun(sections.history.runs)?.runId
              : undefined
          }
          title={detail.task ? detail.task.item.title : detail.item.spec.title}
          runs={sections.history?.runs ?? detail.task?.runs ?? []}
        />
      )}
    </>
  );
  const deliveries = acceptanceDeliveries(detail.item?.runs ?? []);
  const readOnlyInteraction =
    !sections.actions &&
    detail.item &&
    !isSourceManagedWork({
      origin: detail.item.origin,
      spec: detail.item.spec,
    }) &&
    detail.item.spec.pipeline !== 'goose' ? (
      <ReadOnlyAgentInteraction
        id={detail.item.id}
        runId={latestRun(detail.item.runs)?.runId}
        panel
      />
    ) : undefined;
  const actions = sections.actions ? (
    <OpsPanel title="Actions">
      <div id="item-actions" tabIndex={-1}>
        {sections.actions}
      </div>
    </OpsPanel>
  ) : (
    readOnlyInteraction
  );
  return (
    <ConsoleWorkspace variant="detail" ariaLabel="Work item">
      <Stack gap={28} data-testid="item-page">
        {sections.summary}
        <ItemHandoff
          handoff={handoff ?? detail.item?.handoff}
          takeover={
            detail.task
              ? takeoverAnchor(
                  {
                    kind: 'github',
                    repo: `${detail.task.repo.owner}/${detail.task.repo.name}`,
                    issue: detail.task.item.number,
                  },
                  detail.task.history?.state,
                )
              : takeoverAnchor(
                  { kind: 'work', id: detail.item.id },
                  detail.item.state,
                )
          }
          canViewSessions={canViewSessions}
        />
        {detail.task?.item.kind === 'pr' && (
          <AcceptancePanel
            key={detail.task.work.url + '@' + detail.task.item.headSha}
            repo={detail.task.repo.owner + '/' + detail.task.repo.name}
            number={detail.task.item.number}
          />
        )}
        {detail.item?.delivery?.hold && (
          <DraftHandoffPanel
            id={detail.item.id}
            delivery={detail.item.delivery}
            canRelease={
              detail.item.state !== 'running' &&
              detail.item.state !== 'canceled' &&
              (canDispatch ?? canOperate ?? false)
            }
          />
        )}
        {deliveries.map((d) => (
          <AcceptancePanel
            key={d.runId + '@' + d.head}
            repo={d.repo}
            number={d.number}
            anchor={'acceptance-' + (d.mergeCommit ?? d.runId)}
            workId={detail.item?.id}
          />
        ))}
        {sections.history ? (
          <TaskDetailHistory
            item={sections.history}
            events={sections.timeline}
            actions={actions}
            source={source}
            audit={sections.audit}
            canViewDeploys={canViewSessions}
            canViewSessions={canViewSessions}
          />
        ) : (
          <>
            {actions}
            {source}
            {sections.runs}
          </>
        )}
        <OpsPanel title="External artifacts">
          <ArtifactList filter={artifactFilter} />
        </OpsPanel>
      </Stack>
    </ConsoleWorkspace>
  );
}
