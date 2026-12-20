import type { ItemView } from '@agent-lcars/work/derive';
import {
  Anchor,
  Group,
  Stack,
  TableTbody,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';
import type { ReactNode } from 'react';

import { DataTable } from '../data-table';
import { OpsPanel } from '../ops-primitives';
import { SessionRow } from '../session-row';
import { Conversation } from '../work/conversation';
import { resultRefs } from '../work/result-refs';
import { safeHttpUrl } from '../work/safe-url';
import { RunRow } from './runs-section';

export function RunsTable({ runs }: { runs: ItemView['runs'] }) {
  if (runs.length === 0) {
    return (
      <Text c="dimmed" size="sm">
        No runs yet.
      </Text>
    );
  }
  return (
    <DataTable minWidth={560}>
      <TableThead>
        <TableTr>
          <TableTh>Run</TableTh>
          <TableTh>State</TableTh>
          <TableTh>Executor</TableTh>
          <TableTh>Result</TableTh>
          <TableTh>Summary</TableTh>
          <TableTh>Ref</TableTh>
        </TableTr>
      </TableThead>
      <TableTbody>
        {runs.map((run) => (
          <RunRow key={run.runId} form="table" itemRun={run} />
        ))}
      </TableTbody>
    </DataTable>
  );
}

/** The item page's history sections, in the order the information
 * architecture fixes: Conversation, Runs, Sessions, Deliverables. The page
 * renders the summary, source and actions above them. */
export function TaskDetailHistory({
  item,
  audit,
  canViewSessions,
}: {
  item: ItemView;
  audit?: ReactNode;
  /** Session links open `/sessions`, which is admin only. */
  canViewSessions: boolean;
}) {
  const deliverables = item.runs.filter(
    (run) => resultRefs(run.result).length > 0,
  );
  return (
    <Stack
      gap="md"
      data-testid="task-detail-history"
      style={{ minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <OpsPanel title="Conversation">
        {item.runs.length === 0 ? (
          <Text size="sm" c="dimmed">
            No conversation yet.
          </Text>
        ) : (
          <Conversation item={item} canViewSessions={canViewSessions} />
        )}
      </OpsPanel>
      <OpsPanel title="Runs" count={item.runs.length}>
        <RunsTable runs={item.runs} />
        {audit}
      </OpsPanel>
      <OpsPanel title="Sessions" count={item.sessions.length}>
        {item.sessions.length === 0 ? (
          <Text c="dimmed" size="sm">
            No sessions yet.
          </Text>
        ) : (
          <Stack gap={4}>
            {item.sessions.map((session) => (
              <SessionRow
                key={session.sessionId}
                form="card"
                itemSession={session}
                canViewSessions={canViewSessions}
                // The item is still open: derived from state already on
                // hand, not a new fetch.
                pinned={
                  item.state === 'running' ||
                  item.state === 'parked' ||
                  item.state === 'failed'
                }
              />
            ))}
          </Stack>
        )}
      </OpsPanel>
      <OpsPanel
        title="Deliverables"
        count={deliverables.length}
        data-testid="task-deliverables"
      >
        {deliverables.length === 0 ? (
          <Text size="sm" c="dimmed">
            No deliverables yet.
          </Text>
        ) : (
          deliverables.map((run) => (
            <Group key={run.runId} gap="xs" wrap="wrap">
              <Text size="xs" c="dimmed">
                {run.runId}
              </Text>
              {resultRefs(run.result).map((ref) =>
                safeHttpUrl(ref) ? (
                  <Anchor
                    key={ref}
                    href={safeHttpUrl(ref)}
                    target="_blank"
                    rel="noreferrer"
                    size="sm"
                  >
                    {ref}
                  </Anchor>
                ) : (
                  <Text key={ref} size="sm">
                    {ref}
                  </Text>
                ),
              )}
            </Group>
          ))
        )}
      </OpsPanel>
    </Stack>
  );
}
