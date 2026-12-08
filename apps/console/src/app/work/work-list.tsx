import { QUEUE_PIPELINE_MAX_LIVE_CLAIMS } from '@agent-lcars/orchestrator';
import { workRepository } from '@agent-lcars/work';
import type { ItemState, ItemView } from '@agent-lcars/work/derive';
import { latestRun, workTitle } from '@agent-lcars/work/derive';
import {
  Anchor,
  Badge,
  Card,
  Group,
  Stack,
  Table,
  TableScrollContainer,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
  Title,
} from '@mantine/core';

import { ExecutionStatus } from '../execution-status';
import { IssueSourceLink } from '../issue-source';
import { RelativeTime } from '../relative-time';
import { eventOperation } from './event-work';

/** parked < running < done < canceled - a parked item is the one most
 *  likely to need attention (it settled without success and nobody has
 *  redispatched it yet), so it sorts to the top of recent work. */
const STATE_ORDER: Record<ItemState, number> = {
  failed: -1,
  parked: 0,
  running: 1,
  done: 2,
  canceled: 3,
};

/** The mockup's state marks: a square of the status colour beside the label.
 *  Status colour, never the route accent. */
const STATE_TONE: Record<ItemState, string> = {
  running: 'busy',
  parked: 'warn',
  failed: 'fail',
  done: 'ok',
  canceled: 'idle',
};

type Priority = ItemView['spec']['priority'];

/** Queue position: urgent before normal before background, FIFO within. */
const PRIORITY_ORDER: Record<NonNullable<Priority>, number> = {
  urgent: 0,
  normal: 1,
  background: 2,
};

const PRIORITY_LABEL: Record<NonNullable<Priority>, string> = {
  urgent: 'P1',
  normal: 'P2',
  background: 'P3',
};

function priorityOf(item: ItemView): NonNullable<Priority> {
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
    <span className="work-priority" title={priority}>
      {PRIORITY_LABEL[priority]}
    </span>
  );
}

function StateMark({ item }: { item: ItemView }) {
  // A done report has no PR or link to show; say what the result is.
  const report =
    item.state === 'done' && item.runs.at(-1)?.result?.summary === 'report';
  return (
    <span className="work-state" data-tone={STATE_TONE[item.state]}>
      {report ? 'done · report' : item.state}
    </span>
  );
}

function ItemCell({ item }: { item: ItemView }) {
  const run = latestRun(item.runs);
  return (
    <>
      <span className="work-item-ref">
        {workRepository(item.spec)} · {item.origin.principal}
      </span>
      {item.issue ? <IssueSourceLink issue={item.issue} /> : null}
      {run?.sourceRevision && (
        <Text size="xs">Event-driven · {eventOperation(run)}</Text>
      )}
      <Anchor href={`/work/${item.id}`} className="work-item-title">
        {workTitle(item)}
      </Anchor>
    </>
  );
}

/** One work item, laid out for a phone rather than truncated into a table
 *  row (same "cards below `sm`" split the sessions archive uses). */
function WorkCard({ item, admitted }: { item: ItemView; admitted: boolean }) {
  return (
    <article className="work-mobile-row" data-testid={`work-card-${item.id}`}>
      <Stack gap={4}>
        <ItemCell item={item} />
        <Group
          align="center"
          wrap="wrap"
          gap={8}
          className="work-mobile-row__meta"
        >
          <PriorityMark item={item} />
          <Badge variant="default" size="xs">
            {pipelineLabel(item)}
          </Badge>
          <StateMark item={item} />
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

function WorkTable({
  items,
  admitted,
}: {
  items: ItemView[];
  admitted: boolean;
}) {
  return (
    <TableScrollContainer minWidth={640} className="work-table-scroll">
      <Table
        highlightOnHover
        verticalSpacing="xs"
        fz="sm"
        className="work-table"
      >
        <TableThead>
          <TableTr>
            <TableTh>Pri</TableTh>
            <TableTh>Item</TableTh>
            <TableTh>Agent</TableTh>
            <TableTh>State</TableTh>
            <TableTh className="work-table__num">
              {admitted ? 'Waiting' : 'Updated'}
            </TableTh>
          </TableTr>
        </TableThead>
        <TableTbody>
          {items.map((item) => (
            <TableTr key={item.id}>
              <TableTd>
                <PriorityMark item={item} />
              </TableTd>
              <TableTd className="work-table__item">
                <ItemCell item={item} />
              </TableTd>
              <TableTd>
                <Badge variant="default" size="xs">
                  {pipelineLabel(item)}
                </Badge>
              </TableTd>
              <TableTd>
                <StateMark item={item} />
                <WorkExecution item={item} />
              </TableTd>
              <TableTd className="work-table__num">
                <RelativeTime
                  iso={admitted ? admittedAt(item) : item.updatedAt}
                  variant="compact"
                />
              </TableTd>
            </TableTr>
          ))}
        </TableTbody>
      </Table>
    </TableScrollContainer>
  );
}

/** A Work panel's head (design/fleet-console.html `.panel-head`). */
function WorkPanelHead({
  title,
  count,
  meta,
  className,
  wrap = 'nowrap',
}: {
  title: string;
  count: number;
  meta: string;
  className?: string;
  /** Phones let the meta wrap under the title. */
  wrap?: 'wrap' | 'nowrap';
}) {
  return (
    <Group
      gap={10}
      align="baseline"
      wrap={wrap}
      className={['work-panel__head', className].filter(Boolean).join(' ')}
    >
      <Title order={2}>{title}</Title>
      <span className="work-panel__count">{count}</span>
      <span className="work-panel__meta">{meta}</span>
    </Group>
  );
}

function WorkPanel({
  title,
  items,
  meta,
  admitted,
}: {
  title: string;
  items: ItemView[];
  meta: string;
  admitted: boolean;
}) {
  return (
    <Card
      withBorder
      className="lcars-panel work-panel"
      data-testid={admitted ? 'work-admitted-queue' : 'work-recent'}
    >
      <WorkPanelHead title={title} count={items.length} meta={meta} />
      {items.length === 0 ? (
        <Text c="dimmed" size="sm" py="sm">
          {admitted ? 'Nothing admitted is waiting or running.' : 'None.'}
        </Text>
      ) : (
        <WorkTable items={items} admitted={admitted} />
      )}
    </Card>
  );
}

/** Admitted work - still running or waiting to run - in queue order. */
export function admittedQueue(items: ItemView[]): ItemView[] {
  return items
    .filter((item) => item.state === 'running')
    .sort(
      (a, b) =>
        PRIORITY_ORDER[priorityOf(a)] - PRIORITY_ORDER[priorityOf(b)] ||
        admittedAt(a).localeCompare(admittedAt(b)),
    );
}

/** Everything else: stopped work first, then most recently updated. */
export function recentWork(items: ItemView[]): ItemView[] {
  return items
    .filter((item) => item.state !== 'running')
    .sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
}

/**
 * The `/work` list as design/fleet-console.html draws it: an "Admitted
 * queue" panel (Pri · Item · Agent · State · Waiting) and the rest of the
 * page's items as "Recent work" in the same columns. Server-safe (no hooks).
 * Below `sm` both become one card list, with the same grouping.
 */
export function WorkList({ items }: { items: ItemView[] }) {
  if (items.length === 0) {
    return (
      <Text c="dimmed" size="sm">
        No work items yet.
      </Text>
    );
  }

  const queue = admittedQueue(items);
  const recent = recentWork(items);
  // Oldest across priorities, not the head of the queue.
  const oldest = queue
    .map(admittedAt)
    .reduce<string | undefined>(
      (min, at) => (min === undefined || at < min ? at : min),
      undefined,
    );

  const queueMeta = [
    'FIFO within priority',
    providerCeilingMeta(),
    oldest && `oldest ${relativeAge(oldest)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const recentMeta = 'stopped first · then most recently updated';

  return (
    <>
      {/* Phones keep the panels' heads (title, count, meta) over card rows. */}
      <Stack gap={0} hiddenFrom="sm" data-testid="work-cards">
        <WorkPanelHead
          title="Admitted queue"
          count={queue.length}
          meta={queueMeta}
          className="work-cards__group"
          wrap="wrap"
        />
        {queue.length === 0 ? (
          <Text c="dimmed" size="sm" className="work-cards__empty">
            Nothing admitted is waiting or running.
          </Text>
        ) : (
          queue.map((item) => <WorkCard key={item.id} item={item} admitted />)
        )}
        <WorkPanelHead
          title="Recent work"
          count={recent.length}
          meta={recentMeta}
          className="work-cards__group"
          wrap="wrap"
        />
        {recent.length === 0 ? (
          <Text c="dimmed" size="sm" className="work-cards__empty">
            None.
          </Text>
        ) : (
          recent.map((item) => (
            <WorkCard key={item.id} item={item} admitted={false} />
          ))
        )}
      </Stack>

      <Stack gap={28} visibleFrom="sm" className="work-panels">
        <WorkPanel
          title="Admitted queue"
          items={queue}
          admitted
          meta={queueMeta}
        />
        <WorkPanel
          title="Recent work"
          items={recent}
          admitted={false}
          meta={recentMeta}
        />
      </Stack>
    </>
  );
}

/** Server-rendered age for a panel caption; rows use RelativeTime. */
/** The mockup's `codex & opencode ceiling 1`: the server-owned live-claim
 * ceilings, providers sharing a ceiling named together. Codex's ceiling
 * applies only near a shared-login refresh (pipelineLiveClaimCeiling), so the
 * static caption omits it; live admission status reports the one in force. */
export function providerCeilingMeta(
  ceilings: Readonly<Record<string, number | undefined>> = {
    ...QUEUE_PIPELINE_MAX_LIVE_CLAIMS,
    codex: undefined,
  },
): string | undefined {
  const byCeiling = new Map<number, string[]>();
  for (const [pipeline, ceiling] of Object.entries(ceilings).sort()) {
    if (ceiling === undefined) continue;
    byCeiling.set(ceiling, [...(byCeiling.get(ceiling) ?? []), pipeline]);
  }
  const parts = [...byCeiling].map(
    ([ceiling, pipelines]) => `${pipelines.join(' & ')} ceiling ${ceiling}`,
  );
  return parts.length === 0 ? undefined : parts.join(' · ');
}

function relativeAge(iso: string): string {
  const minutes = Math.max(
    0,
    Math.round((Date.now() - Date.parse(iso)) / 60_000),
  );
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? `${hours}h ${minutes % 60}m`
    : `${Math.floor(hours / 24)}d`;
}
