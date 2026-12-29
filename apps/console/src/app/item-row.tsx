import { isSourceManagedWork, workRepository } from '@agent-lcars/work';
import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import { latestRun, workTitle } from '@agent-lcars/work/derive';
import {
  Anchor,
  Badge,
  Group,
  Stack,
  TableTd,
  TableTr,
  Text,
} from '@mantine/core';
import type { ReactNode } from 'react';

import type { ActionItem } from '../lib/action-items';
import type { ClaimedIdleReason } from '../lib/claimed-idle';
import type { CliSession } from '../lib/cli-sessions';
import { itemHref } from '../lib/item-href';
import { markdownText } from '../lib/markdown-preview';
import { repoKey } from '../lib/watched-repo';
import { RepoBadge } from './agent-activity-panel';
import { BridgePaneLink } from './bridge-pane-link';
import { ExecutionStatus } from './execution-status';
import { formatRelativeTime } from './format';
import { IssueSourceLink } from './issue-source';
import { CloseIssueButton, ItemOverflowMenu } from './item-overflow-menu';
import {
  CLAIMED_IDLE_REASON_TONE,
  ITEM_STATE_TONE,
  StateMark,
} from './ops-primitives';
import { RelativeTime } from './relative-time';
import { eventOperation } from './work/event-work';
import {
  type CancelAction,
  type RedispatchAction,
  WorkActions,
} from './work/work-actions';

/**
 * The one work item row (docs/console-information-architecture.md, "Rows,
 * tables, panels and status marks"). Every list of a work item draws it;
 * `form` picks a `table` row or a `card`, and the list picks its fields by
 * the item view it holds:
 *
 * - `item`, the item view: Work's admitted queue and recent work (`table`,
 *   and `card` on a phone).
 * - `stopped`, a work summary: Work's stopped work (`card`), previewing in
 *   the pane through `selectHref`, with its cancel and redispatch.
 * - `claimed`, a claimed GitHub item: Work's claimed-idle work (`card`),
 *   with its lock, reason, session link, close and menu.
 * - `waiting`, a GitHub item on a wait: Bridge's post-deploy and blocked
 *   items (`card`), previewing in the pane through `selectHref`.
 */
export type WorkRowItem = ItemView & { deploySummary?: string };

export type ItemRowProps =
  | { form: 'table' | 'card'; item: WorkRowItem; admitted: boolean }
  | {
      form: 'card';
      stopped: WorkSummary;
      /** The row's `?sel=` preview on the page that lists it. */
      selectHref: string;
      cancel: CancelAction;
      redispatch: RedispatchAction;
    }
  | {
      form: 'card';
      claimed: ActionItem;
      /** The orchestrator's active run, when it holds the item's lock. */
      activeRunState?: string;
      reason?: ClaimedIdleReason;
      /** The item's most recent CLI session, any liveness. */
      session?: CliSession;
    }
  | {
      form: 'card';
      waiting: ActionItem;
      wait: 'deploy' | 'blocked';
      selectHref: string;
    };

export function ItemRow(props: ItemRowProps) {
  if ('stopped' in props) return <StoppedItemCard {...props} />;
  if ('claimed' in props) return <ClaimedItemCard {...props} />;
  if ('waiting' in props) return <WaitingItemCard {...props} />;
  return props.form === 'table' ? (
    <WorkItemTableRow item={props.item} admitted={props.admitted} />
  ) : (
    <WorkItemCard item={props.item} admitted={props.admitted} />
  );
}

/** A GitHub-anchored parked item has no native `workId` for `redispatch`
 *  (see `workIdSchema`), so it never gets the native `WorkActions` button
 *  a native item does -- it can look, at a glance, like redispatch is
 *  broken for every row but the last (#1816). Point at the one recovery
 *  step that actually works for this anchor instead of rendering nothing.
 *  Exported for the stopped-work preview, which repeats the same
 *  fallback. */
export function githubIssueHref(anchor: {
  repo: string;
  issue: number;
}): string {
  return `https://github.com/${anchor.repo}/issues/${anchor.issue}`;
}

type Priority = ItemView['spec']['priority'];

const PRIORITY_LABEL: Record<NonNullable<Priority>, string> = {
  urgent: 'P1',
  normal: 'P2',
  background: 'P3',
};

export function priorityOf(item: ItemView): NonNullable<Priority> {
  return item.spec.priority ?? 'normal';
}

/** When the item's current run was admitted. A replied-to or redispatched
 * item is re-admitted by a new run, so its place in the queue and its
 * waiting age come from that run, not from the item's first creation. */
export function admittedAt(item: ItemView): string {
  return latestRun(item.runs)?.createdAt ?? item.createdAt;
}

function WorkExecution({ item }: { item: ItemView }) {
  const run = latestRun(item.runs);
  return run ? <ExecutionStatus run={run} /> : null;
}

function pipelineLabel(item: ItemView): string {
  const latest = latestRun(item.runs);
  return latest?.providerFallback?.trigger === undefined
    ? item.spec.pipeline
    : `${latest.pipeline} (fallback; requested ${item.spec.pipeline})`;
}

function PriorityMark({ item }: { item: ItemView }) {
  const priority = priorityOf(item);
  return (
    <span className="item-priority" title={priority}>
      {PRIORITY_LABEL[priority]}
    </span>
  );
}

function ItemStateMark({ item }: { item: ItemView }) {
  // A done report has no PR or link to show; say what the result is.
  const report =
    item.state === 'done' && item.runs.at(-1)?.result?.summary === 'report';
  return (
    <StateMark tone={ITEM_STATE_TONE[item.state]}>
      {report ? 'done · report' : item.state}
    </StateMark>
  );
}

function ItemCell({ item }: { item: WorkRowItem }) {
  const run = latestRun(item.runs);
  const message =
    item.state !== 'running' &&
    run?.result?.message &&
    markdownText(run.result.message);
  return (
    <>
      <span className="item-ref">
        {workRepository(item.spec)} · {item.origin.principal}
      </span>
      {item.issue ? <IssueSourceLink issue={item.issue} /> : null}
      {run?.sourceRevision && (
        <Text size="xs">Event-driven · {eventOperation(run)}</Text>
      )}
      <Anchor
        href={`/work/${encodeURIComponent(item.id)}`}
        className="item-title"
      >
        {workTitle(item)}
      </Anchor>
      {item.deploySummary && <Text size="sm">{item.deploySummary}</Text>}
      {message && (
        <Text size="sm" lineClamp={2} style={{ overflowWrap: 'anywhere' }}>
          {message.length > 240 ? message.slice(0, 240) + '…' : message}
        </Text>
      )}
    </>
  );
}

function WorkItemTableRow({
  item,
  admitted,
}: {
  item: WorkRowItem;
  admitted: boolean;
}) {
  return (
    <TableTr data-testid={`work-row-${item.id}`}>
      <TableTd>
        <PriorityMark item={item} />
      </TableTd>
      <TableTd className="data-table__item">
        <ItemCell item={item} />
      </TableTd>
      <TableTd>
        <Badge variant="default" size="xs">
          {pipelineLabel(item)}
        </Badge>
      </TableTd>
      <TableTd>
        <ItemStateMark item={item} />
        <WorkExecution item={item} />
      </TableTd>
      <TableTd className="data-table__num">
        <RelativeTime
          iso={admitted ? admittedAt(item) : item.updatedAt}
          variant="compact"
        />
      </TableTd>
    </TableTr>
  );
}

/** One work item laid out for a phone rather than truncated into a table
 *  row (same "cards below `sm`" split the sessions archive uses). */
function WorkItemCard({
  item,
  admitted,
}: {
  item: WorkRowItem;
  admitted: boolean;
}) {
  return (
    <article className="item-card" data-testid={`work-card-${item.id}`}>
      <Stack gap={4}>
        <ItemCell item={item} />
        <Group align="center" wrap="wrap" gap={8} className="item-card__meta">
          <PriorityMark item={item} />
          <Badge variant="default" size="xs">
            {pipelineLabel(item)}
          </Badge>
          <ItemStateMark item={item} />
          <Text size="xs" c="dimmed">
            {admitted ? 'waiting ' : 'updated '}
            <RelativeTime
              iso={admitted ? admittedAt(item) : item.updatedAt}
              variant="compact"
            />
          </Text>
        </Group>
        <WorkExecution item={item} />
      </Stack>
    </article>
  );
}

/** Every control on a stopped-work row acts on exactly one row, and that
 *  was not visible: the rows were an undivided stack and every button read
 *  just "Redispatch" (#1816). Each row is delimited and its controls name
 *  their own item. */
function StoppedItemCard({
  stopped: item,
  selectHref,
  cancel,
  redispatch,
}: Extract<ItemRowProps, { stopped: WorkSummary }>) {
  const latest = item.runs[item.runs.length - 1];
  return (
    <Group
      className="parked-work-row"
      justify="space-between"
      wrap="wrap"
      gap="sm"
    >
      <Stack gap={2} style={{ minWidth: 0, flex: '1 1 16rem' }}>
        <BridgePaneLink
          mobileHref={itemHref(item.anchor)}
          paneHref={selectHref}
          size="sm"
          fw={600}
          c="inherit"
          td="none"
          className="preview-link operations-item-title"
        >
          {item.spec.title}
        </BridgePaneLink>
        <Text size="xs" c="dimmed">
          {workRepository(item.spec)} ·{' '}
          <span>{latest?.result?.summary ?? 'lost'}</span> · {item.state}{' '}
          {formatRelativeTime(item.updatedAt)}
        </Text>
      </Stack>
      {isSourceManagedWork({
        origin: item.origin,
        spec: item.spec,
      }) ? null : 'workId' in item.anchor ? (
        <WorkActions
          key={item.anchor.workId}
          issueBacked={Boolean(item.issue) || item.origin.channel === 'linear'}
          retryBlocked={item.retryBlocked}
          id={item.anchor.workId}
          state={item.state}
          label={item.spec.title}
          latestRunId={latestRun(item.runs)?.runId}
          cancel={cancel}
          redispatch={redispatch}
        />
      ) : (
        <Anchor
          href={githubIssueHref(item.anchor)}
          target="_blank"
          rel="noreferrer"
          size="xs"
          c="dimmed"
        >
          Redispatch on GitHub (remove and re-add its <code>agent:*</code>{' '}
          label) ↗
        </Anchor>
      )}
    </Group>
  );
}

/** A GitHub item's kind. The claimed-idle row's filled, small treatment
 *  matches the live/queued badges in Active dispatches; Bridge's wait rows
 *  keep their quieter outline. */
function ItemKindBadge({
  kind,
  quiet = false,
}: {
  kind: ActionItem['kind'];
  quiet?: boolean;
}) {
  return (
    <Badge
      variant={quiet ? 'outline' : 'filled'}
      color="gray"
      size={quiet ? 'xs' : 'sm'}
      style={{ flexShrink: 0 }}
    >
      {kind === 'pr' ? 'PR' : 'Issue'}
    </Badge>
  );
}

/**
 * A two-line claimed-idle row: the item needs no decision from the
 * maintainer right now, so it carries no full-weight controls beyond its
 * close and menu. The second line always renders, so every row carries at
 * least two lines of information (#169); it folds in author and labels when
 * the item has them.
 */
function ClaimedItemCard({
  claimed: item,
  activeRunState,
  reason,
  session,
}: Extract<ItemRowProps, { claimed: ActionItem }>) {
  return (
    <div className="operations-row">
      <Stack gap={4} data-testid={`compact-item-${item.number}`}>
        <Group gap="xs" wrap="wrap" align="center">
          <ItemKindBadge kind={item.kind} />
          <RepoBadge repo={item.repo} />
        </Group>
        <Anchor
          href={itemHref({ repo: repoKey(item.repo), issue: item.number })}
          size="sm"
          fw={600}
          c="inherit"
          className="operations-item-title"
          style={{ minWidth: 0 }}
        >
          #{item.number} {item.title}
        </Anchor>
        <Group gap="xs" wrap="wrap" align="center">
          <Text size="xs" c="dimmed" style={{ minWidth: 0, flex: '1 1 12rem' }}>
            updated <RelativeTime iso={item.updatedAt} />
            {item.author && ` · by ${item.author}`}
            {item.labels.length > 0 && ` · ${item.labels.join(', ')}`}
          </Text>
          <Anchor
            href={item.url}
            target="_blank"
            rel="noreferrer"
            size="xs"
            miw={44}
            style={{ flexShrink: 0 }}
          >
            GitHub ↗
          </Anchor>
          <Group gap={4} wrap="nowrap">
            {activeRunState && (
              <StateMark tone="busy" data-testid="claimed-idle-active-run">
                locked · {activeRunState}
              </StateMark>
            )}
            {reason && (
              <StateMark
                tone={CLAIMED_IDLE_REASON_TONE[reason.kind]}
                data-testid="claimed-idle-reason"
                title={
                  reason.kind === 'observing' && item.observeUntil
                    ? item.observeUntil
                    : reason.label
                }
              >
                {reason.label}
              </StateMark>
            )}
            {session && (
              <Anchor
                href={`/sessions/${encodeURIComponent(session.sessionId)}`}
                size="xs"
                c="dimmed"
                data-testid="claimed-idle-session-link"
              >
                session
              </Anchor>
            )}
          </Group>
        </Group>
      </Stack>
      <Group gap={4} wrap="nowrap" className="operations-row__actions">
        {reason?.kind === 'finished' && <CloseIssueButton item={item} />}
        <ItemOverflowMenu item={item} />
      </Group>
    </div>
  );
}

const WAIT_ROW_TEST_ID = {
  deploy: 'deploy-wait-item',
  blocked: 'blocked-item',
} as const;

/** A Bridge wait row: kind, repository, a selectable title, and one direct
 *  link, the same shape for post-deploy and blocked items. */
function WaitingItemCard({
  waiting: item,
  wait,
  selectHref,
}: Extract<ItemRowProps, { waiting: ActionItem }>) {
  const link = (label: ReactNode, className: string, title: boolean) => (
    <BridgePaneLink
      mobileHref={item.url}
      paneHref={selectHref}
      target="_blank"
      rel="noreferrer"
      size="sm"
      {...(title ? { fw: 600, c: 'inherit', td: 'none' } : {})}
      className={className}
    >
      {label}
    </BridgePaneLink>
  );
  return (
    <div
      className="operations-row"
      data-testid={`${WAIT_ROW_TEST_ID[wait]}-${item.number}`}
    >
      <Stack gap={6} style={{ minWidth: 0 }}>
        <Group gap="xs" wrap="wrap">
          <ItemKindBadge kind={item.kind} quiet />
          <RepoBadge repo={item.repo} />
        </Group>
        {link(
          `#${item.number} ${item.title}`,
          'preview-link operations-item-title',
          true,
        )}
      </Stack>
      {link(
        `Open ${item.kind === 'pr' ? 'PR' : 'issue'} ↗`,
        'operations-primary-action',
        false,
      )}
    </div>
  );
}
