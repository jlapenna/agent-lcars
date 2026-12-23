import type { ItemTimelineEvent } from '@agent-lcars/work';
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

import { outputReport } from '../../lib/output-report';
import { DataTable } from '../data-table';
import { OpsPanel } from '../ops-primitives';
import { Conversation } from '../work/conversation';
import { deliveryRefs, DeployStatus } from '../work/deploy-status';
import { pullRequest } from '../work/thread-history';
import { safeHttpUrl } from '../work/safe-url';
import { RunRow } from './runs-section';
import { SessionHistory } from './session-history';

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

/** Keep the reply and result alongside the conversation on both item routes. */
export function TaskDetailHistory({
  item,
  events = [],
  actions,
  source,
  audit,
  canViewDeploys = false,
  canViewSessions,
}: {
  item: ItemView;
  events?: ItemTimelineEvent[];
  actions?: ReactNode;
  source?: ReactNode;
  audit?: ReactNode;
  canViewDeploys?: boolean;
  /** Session links open `/sessions`, which is admin only. */
  canViewSessions: boolean;
}) {
  const deliverables = item.runs.flatMap((run, index) => {
    const report = outputReport(run);
    const refs = deliveryRefs(run, canViewDeploys).filter(
      (ref) => ref !== report?.artifactRef,
    );
    return report || refs.length
      ? [{ run, round: index + 1, report, refs }]
      : [];
  });
  const deployKeys = canViewDeploys
    ? [
        ...new Set(
          deliverables
            .flatMap(({ refs }) => refs.map(pullRequest))
            .filter((key) => key !== undefined),
        ),
      ].slice(-10)
    : [];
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
      {actions}
      <OpsPanel
        title="Deliverables"
        count={deliverables.length}
        data-testid="task-deliverables"
      >
        {deployKeys.map((prKey) => (
          <DeployStatus key={prKey} prKey={prKey} item={item} />
        ))}
        {deliverables.length === 0 ? (
          <Text size="sm" c="dimmed">
            No deliverables yet.
          </Text>
        ) : (
          deliverables.map(({ run, round, report, refs }) => (
            <Group key={run.runId} gap="xs" wrap="wrap">
              <Text size="xs" c="dimmed">
                {report ? `Round ${round}` : run.runId}
              </Text>
              {report?.title && <Text size="sm">{report.title}</Text>}
              {report && (
                <Anchor size="sm" href={report.href}>
                  {report.label}
                </Anchor>
              )}
              {report?.warning && <Text size="sm">{report.warning}</Text>}
              {refs.map((ref) =>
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
      {source}
      <OpsPanel title="Runs" count={item.runs.length}>
        <RunsTable runs={item.runs} />
        {audit}
      </OpsPanel>
      <SessionHistory
        item={item}
        events={events}
        canViewSessions={canViewSessions}
      />
    </Stack>
  );
}
