import { QUEUE_PIPELINE_MAX_LIVE_CLAIMS } from '@agent-lcars/orchestrator';
import type { ItemState, ItemView } from '@agent-lcars/work/derive';
import {
  Stack,
  TableTbody,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

import { DataTable } from '../data-table';
import { admittedAt, ItemRow, priorityOf } from '../item-row';
import { OpsPanel } from '../ops-primitives';

export { admittedAt } from '../item-row';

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

type Priority = ItemView['spec']['priority'];

/** Queue position: urgent before normal before background, FIFO within. */
const PRIORITY_ORDER: Record<NonNullable<Priority>, number> = {
  urgent: 0,
  normal: 1,
  background: 2,
};

function WorkTable({
  items,
  admitted,
}: {
  items: ItemView[];
  admitted: boolean;
}) {
  return (
    <DataTable minWidth={640}>
      <TableThead>
        <TableTr>
          <TableTh>Pri</TableTh>
          <TableTh>Item</TableTh>
          <TableTh>Agent</TableTh>
          <TableTh>State</TableTh>
          <TableTh className="data-table__num">
            {admitted ? 'Waiting' : 'Updated'}
          </TableTh>
        </TableTr>
      </TableThead>
      <TableTbody>
        {items.map((item) => (
          <ItemRow key={item.id} form="table" item={item} admitted={admitted} />
        ))}
      </TableTbody>
    </DataTable>
  );
}

/** One Work group as a panel: the table at `sm` and up, the cards below. */
function WorkPanel({
  title,
  items,
  meta,
  admitted,
  form,
}: {
  title: string;
  items: ItemView[];
  meta: string;
  admitted: boolean;
  form: 'table' | 'card';
}) {
  const empty = admitted ? 'Nothing admitted is waiting or running.' : 'None.';
  return (
    <OpsPanel
      title={title}
      count={items.length}
      meta={meta}
      data-testid={
        form === 'card'
          ? undefined
          : admitted
            ? 'work-admitted-queue'
            : 'work-recent'
      }
    >
      {items.length === 0 ? (
        form === 'card' ? (
          <Text c="dimmed" size="sm" className="item-cards__empty">
            {empty}
          </Text>
        ) : (
          <Text c="dimmed" size="sm" py="sm">
            {empty}
          </Text>
        )
      ) : form === 'card' ? (
        items.map((item) => (
          <ItemRow key={item.id} form="card" item={item} admitted={admitted} />
        ))
      ) : (
        <WorkTable items={items} admitted={admitted} />
      )}
    </OpsPanel>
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

  const groups = (form: 'table' | 'card') => (
    <>
      <WorkPanel
        title="Admitted queue"
        items={queue}
        admitted
        meta={queueMeta}
        form={form}
      />
      <WorkPanel
        title="Recent work"
        items={recent}
        admitted={false}
        meta={recentMeta}
        form={form}
      />
    </>
  );

  return (
    <>
      <Stack
        gap={28}
        hiddenFrom="sm"
        className="lcars-panel-stack"
        data-testid="work-cards"
      >
        {groups('card')}
      </Stack>
      <Stack gap={28} visibleFrom="sm" className="lcars-panel-stack">
        {groups('table')}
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
