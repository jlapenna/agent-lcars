import { isSourceManagedWork } from '@agent-lcars/work';
import { type ItemView, latestRun } from '@agent-lcars/work/derive';
import { Alert, Badge, Stack, Text } from '@mantine/core';
import type { ComponentProps, ReactNode } from 'react';

import type { ItemAnchor } from '../../lib/item-href';
import type { LogicalWork, LogicalWorkState } from '../../lib/logical-work';
import type { TaskDetailResult } from '../../lib/task-detail';
import { PipelineBadge } from '../agent-activity-panel';
import { ConsoleCommandUtilities } from '../console-command-utilities';
import { DetailWorkspace } from '../detail-workspace';
import { IssueSourcePanel } from '../issue-source';
import { ItemOverflowMenu } from '../item-overflow-menu';
import { OpsPanel } from '../ops-primitives';
import { NavPageLoading } from '../page-loading';
import { GithubDetailReply } from '../task/github-detail-reply';
import { ReviewWait } from '../task/review-wait';
import { RunsSection } from '../task/runs-section';
import { TaskDetailHistory } from '../task/task-detail-history';
import { withConsolePageShell } from '../with-console-page-shell';
import {
  cancelItem,
  redispatchItem,
  replyToWorkItem,
  updateItem,
} from '../work/actions';
import { EditWork } from '../work/edit-work';
import { WorkSourceEvents } from '../work/event-work-activity';
import { WorkActions } from '../work/work-actions';
import {
  ActionItemSummary,
  ProviderRoutingNotice,
  WorkItemSummary,
  WorkProvenance,
  workState,
} from './item-summary';

const LOGICAL_STATE_LABELS: Record<LogicalWorkState, string> = {
  unavailable: 'Unavailable',
  dispatching: 'dispatching',
  active: 'active',
  'human-needed': 'needs human',
  completed: 'completed',
  anomaly: 'anomaly',
  unknown: 'unknown',
};

const LOGICAL_STATE_COLORS: Record<LogicalWorkState, string> = {
  unavailable: 'gray',
  dispatching: 'blue',
  active: 'blue',
  'human-needed': 'orange',
  completed: 'green',
  anomaly: 'red',
  unknown: 'gray',
};

export type GithubItemDetail = Extract<TaskDetailResult, { status: 'ok' }>;

/** What an item route loaded. The anchor decides which data exists; the page
 * renders whatever sections that data supports. */
export type ItemDetail =
  | { status: 'error'; message: string }
  | { status: 'ok'; item: ItemView; task?: undefined }
  | { status: 'ok'; task: GithubItemDetail; item?: undefined };

export interface ItemPageProps {
  detail: ItemDetail;
  title: string;
  subtitle: string;
  dataAt?: string;
  /** Session links open `/sessions`, which is admin only. */
  canViewSessions: boolean;
  utilities: Omit<
    ComponentProps<typeof ConsoleCommandUtilities>,
    'includeNavigation'
  >;
}

interface Sections {
  summary: ReactNode;
  source?: ReactNode;
  actions?: ReactNode;
  history?: ItemView;
  audit?: ReactNode;
  runs?: ReactNode;
}

function nativeSections(item: ItemView): Sections {
  const sourceManaged = isSourceManagedWork({
    origin: item.origin,
    spec: item.spec,
  });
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
    ) : sourceManaged || item.spec.pipeline === 'goose' ? (
      <Text>{item.spec.description}</Text>
    ) : (
      <EditWork
        id={item.id}
        title={item.spec.title}
        description={item.spec.description}
        running={item.state === 'running'}
        update={updateItem}
      />
    ),
    actions: sourceManaged ? undefined : (
      <WorkActions
        recipe={item.spec.pipeline === 'goose'}
        id={item.id}
        latestRunId={latestRun(item.runs)?.runId}
        state={item.state}
        cancel={cancelItem}
        redispatch={redispatchItem}
        reply={replyToWorkItem}
      />
    ),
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

function githubSections(task: GithubItemDetail): Sections {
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
              <Badge
                variant="filled"
                color={LOGICAL_STATE_COLORS[work.state]}
                size="sm"
                data-testid="logical-work-state"
              >
                {LOGICAL_STATE_LABELS[work.state]}
              </Badge>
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
      <div data-testid="work-spec-snapshot" className="work-spec-snapshot">
        <Text size="xs" c="dimmed">
          Dispatch brief snapshot
        </Text>
        <Text size="sm" fw={600}>
          {spec.title}
        </Text>
        <Text size="sm" c="dimmed" lineClamp={3}>
          {spec.description}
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
              item={item}
            />
          )}
        </Stack>
      ) : undefined,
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
 * in the same order - summary, source, actions, then Conversation, Runs,
 * Sessions and Deliverables - and a section the anchor's data does not
 * support (a GitHub anchor's edit form, a native item's review wait) is
 * simply absent.
 */
export function ItemPageContent({
  detail,
  canViewSessions,
}: Pick<ItemPageProps, 'detail' | 'canViewSessions'>) {
  if (detail.status === 'error') {
    return (
      // The message is the page; a "No data warnings" band above it would
      // contradict it.
      <DetailWorkspace ariaLabel="Work item" warnings={false}>
        <Text c="dimmed" size="sm" data-testid="item-page-error">
          {detail.message}
        </Text>
      </DetailWorkspace>
    );
  }
  const sections = detail.task
    ? githubSections(detail.task)
    : nativeSections(detail.item);
  return (
    <DetailWorkspace ariaLabel="Work item">
      <Stack gap={28} data-testid="item-page">
        {sections.summary}
        {sections.source && (
          <OpsPanel title="Source">{sections.source}</OpsPanel>
        )}
        {sections.history && <WorkSourceEvents item={sections.history} />}
        {sections.actions && (
          <OpsPanel title="Actions">{sections.actions}</OpsPanel>
        )}
        {sections.history ? (
          <TaskDetailHistory
            item={sections.history}
            audit={sections.audit}
            canViewSessions={canViewSessions}
          />
        ) : (
          sections.runs
        )}
      </Stack>
    </DetailWorkspace>
  );
}

export const ItemPage = withConsolePageShell<ItemPageProps>(
  ItemPageContent,
  ({ title, subtitle, dataAt, utilities }) => ({
    className: 'work-page-shell',
    current: 'work',
    dataAt,
    title,
    subtitle,
    utilities: (
      <>
        <div className="console-utilities--desktop">
          <ConsoleCommandUtilities {...utilities} />
        </div>
        <div className="console-utilities--mobile">
          <ConsoleCommandUtilities {...utilities} includeNavigation />
        </div>
      </>
    ),
  }),
);

/** Both item routes stream behind the same fallback, so the Work destination
 * stays highlighted while either loads. */
export function ItemPageLoading() {
  return (
    <NavPageLoading
      current="work"
      title="Work item"
      className="work-page-shell"
      rows={4}
    />
  );
}
