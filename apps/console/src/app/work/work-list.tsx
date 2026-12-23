import type { ItemView } from '@agent-lcars/work/derive';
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
  id,
  admitted,
  form,
}: {
  title: string;
  items: ItemView[];
  id: string;
  admitted: boolean;
  form: 'table' | 'card';
}) {
  if (!items.length) return null;
  return (
    <OpsPanel
      title={title}
      count={items.length}
      data-testid={form === 'table' ? id : undefined}
      meta={admitted ? 'Running and queued' : undefined}
    >
      {form === 'card' ? (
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

/** Surface decisions and failures ahead of the queue on each loaded page. */
export function WorkList({ items }: { items: ItemView[] }) {
  if (!items.length)
    return (
      <Text c="dimmed" size="sm">
        No work items yet.
      </Text>
    );
  const latest = items
    .filter((item) => item.state !== 'running')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const review = latest.filter(
    (item) => item.state === 'failed' || item.state === 'parked',
  );
  const queue = admittedQueue(items);
  const finished = latest.filter(
    (item) => item.state === 'done' || item.state === 'canceled',
  );

  const groups = (form: 'table' | 'card') => (
    <>
      <WorkPanel
        title="Review next"
        id="work-review"
        items={review}
        admitted={false}
        form={form}
      />
      <WorkPanel
        title="In progress"
        id="work-admitted-queue"
        items={queue}
        admitted
        form={form}
      />
      <WorkPanel
        title="Finished"
        id="work-finished"
        items={finished}
        admitted={false}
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
