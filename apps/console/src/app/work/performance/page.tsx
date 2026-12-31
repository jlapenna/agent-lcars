import {
  Group,
  Stack,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';
import Link from 'next/link';

import { loadPerformance } from '@/lib/console-views';
import type { Outcome } from '@/lib/factory';

import { ConsoleMessage } from '../../console-message';
import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { DataTable } from '../../data-table';
import { OpsPanel, StateMark, UNAVAILABLE } from '../../ops-primitives';
import { PacificTime } from '../../pacific-time';
import { WorkSubnav } from '../work-subnav';
import type { metrics } from './metrics';

type Summary = ReturnType<typeof metrics>;
const currentPeriod = 'Last 7 days';
const previousPeriod = 'Previous 7 days';
const pct = (n?: number) => (n === undefined ? UNAVAILABLE : n + '%');
function values(s: Summary) {
  return [
    [
      'Cost per priced verified PR',
      s.cost === undefined ? UNAVAILABLE : '$' + s.cost.toFixed(2),
      s.priced +
        ' of ' +
        s.verified +
        ' priced · $' +
        s.estimated.toFixed(2) +
        ' estimated total',
    ],
    [
      'First-review verified deliveries',
      pct(s.first),
      s.firstVerified + ' of ' + s.deliveries + ' reviewed deliveries',
    ],
    [
      'Acceptance coverage',
      pct(s.coverage),
      s.passed + ' of ' + s.total + ' criteria',
    ],
    [
      'Formal human change requests per delivery',
      s.interventions?.toFixed(2) ?? UNAVAILABLE,
      'Excludes messages, replies and other operator actions',
    ],
    ['Recurring defects', pct(s.recurrence), s.diagnosed + ' diagnosed groups'],
    ['Autonomous recovery', pct(s.recovery), s.groups + ' failure groups'],
  ] as const;
}

const succeeded = (row: Outcome) =>
  row.state === 'recovered' || row.state === 'verified';

function Receipt({ row }: { row: Outcome }) {
  return (
    <Stack gap={4} className="ops-wrap">
      <Group gap="xs">
        <StateMark tone={succeeded(row) ? 'ok' : row.due ? 'busy' : 'warn'}>
          {row.state}
        </StateMark>
        <Text size="sm" c="dimmed">
          {row.at.slice(0, 10)}
        </Text>
        {row.kind === 'delivery' ? (
          <>
            <a
              href={
                'https://github.com/' +
                row.repo +
                '/pull/' +
                row.number +
                (row.review ? '#pullrequestreview-' + row.review : '')
              }
            >
              {row.repo}#{row.number}
            </a>
            {row.total && (
              <Text size="sm">
                {row.passed} of {row.total} verified
              </Text>
            )}
            {row.regression && (
              <Link prefetch={false} href={'/work/' + row.regression}>
                Regression
              </Link>
            )}
            {row.regressionCoverage && (
              <a
                href={`https://github.com/${row.repo}/pull/${row.number}#pullrequestreview-${row.regressionCoverage.review}`}
              >
                Regression covered · {row.regressionCoverage.findings.length}{' '}
                findings
              </a>
            )}
          </>
        ) : (
          <>
            <Text>
              {row.family} · {row.diagnosis?.cause ?? row.summary} ·{' '}
              {row.succeeded} of {row.members.length} recovered
            </Text>
            {row.investigation && (
              <Link prefetch={false} href={'/work/' + row.investigation}>
                Investigation
              </Link>
            )}
            {row.retries.map((r, i) => (
              <Link prefetch={false} key={r.id} href={'/work/' + r.workId}>
                {i ? 'Retry ' + i : 'Canary'}
              </Link>
            ))}
          </>
        )}
      </Group>
      {row.kind === 'group' && row.diagnosis && (
        <Text size="sm">{row.diagnosis.recommendation}</Text>
      )}
    </Stack>
  );
}

function Receipts({ title, rows }: { title: string; rows: Outcome[] }) {
  if (!rows.length) return null;
  return (
    <OpsPanel title={title} count={rows.length} meta="Last 14 days">
      <Stack>
        {rows.map((row) => (
          <Receipt
            key={
              row.kind === 'delivery'
                ? row.repo + row.number + row.head
                : row.signature + row.at
            }
            row={row}
          />
        ))}
      </Stack>
    </OpsPanel>
  );
}

async function Performance() {
  const performance = await loadPerformance(Date.now());
  if (!performance)
    return (
      <OpsPanel title="Factory records unavailable">
        Could not load outcomes.
      </OpsPanel>
    );
  const { rows, receiptWindow } = performance;
  if (!rows.length && performance.trajectories?.attempts === 0)
    return (
      <OpsPanel title="No outcomes yet">
        New merged reviews and recurring scheduled failures appear here after
        maintenance.
      </OpsPanel>
    );
  const current = values(performance.current);
  const previous = values(performance.previous);
  return (
    <div className="ops-stack">
      <OpsPanel title="Delivery and recovery" meta="Rolling seven-day periods">
        <Stack gap="sm">
          <Text size="sm">
            Complete period totals · {receiptWindow.records} receipts · showing{' '}
            {receiptWindow.listed} most recent. Window:{' '}
            <PacificTime value={receiptWindow.from} /> to{' '}
            <PacificTime value={receiptWindow.until} />.
          </Text>
          {performance.costIncomplete && <Text>Cost data is incomplete.</Text>}
          <DataTable
            stack
            className="period-comparison"
            aria-label="Factory outcomes"
          >
            <TableThead>
              <TableTr>
                <TableTh>Metric</TableTh>
                <TableTh>{currentPeriod}</TableTh>
                <TableTh>{previousPeriod}</TableTh>
              </TableTr>
            </TableThead>
            <TableTbody>
              {current.map(([label, value, note], i) => (
                <TableTr key={label}>
                  <TableTh scope="row">{label}</TableTh>
                  <TableTd>
                    <Text hiddenFrom="sm" size="xs" c="dimmed">
                      {currentPeriod}
                    </Text>
                    <Text fw={600}>{value}</Text>
                    <Text size="xs" c="dimmed">
                      {note}
                    </Text>
                  </TableTd>
                  <TableTd>
                    <Text hiddenFrom="sm" size="xs" c="dimmed">
                      {previousPeriod}
                    </Text>
                    <Text>{previous[i]?.[1]}</Text>
                    <Text size="xs" c="dimmed">
                      {previous[i]?.[2]}
                    </Text>
                  </TableTd>
                </TableTr>
              ))}
            </TableTbody>
          </DataTable>
          <Text size="sm">
            Verified deliveries passed all criteria. First-review verification
            also requires one marked review; this is not a source-defect rate.
            Costs use attributed session shares for priced PRs. Recurrence
            counts matching failure signatures on earlier UTC days in the 14-day
            window. A dash means insufficient evidence.
          </Text>
        </Stack>
      </OpsPanel>
      <OpsPanel title="Admitted execution trajectories" meta="Last 14 days">
        {performance.trajectories ? (
          (() => {
            const t = performance.trajectories;
            return (
              <Stack gap="sm">
                <Text>
                  {t.attempts} attempts · showing {t.listed} recent.{' '}
                  <PacificTime value={t.from} /> to{' '}
                  <PacificTime value={t.until} />.
                </Text>
                <Text size="sm">
                  {Object.entries(t.roles)
                    .map(([role, count]) => `${role}: ${count}`)
                    .join(' · ')}
                </Text>
                <Text size="sm">
                  {Object.entries(t.outcomes)
                    .map(([outcome, count]) => `${outcome}: ${count}`)
                    .join(' · ')}
                </Text>
                <Text size="sm">
                  {t.exactHeadAttempts} of {t.attempts} attempts have exact
                  PR-head attribution. {t.missingTasks} task joins unavailable.
                </Text>
                {t.sessions.available ? (
                  <Text size="sm">
                    {t.sessions.complete
                      ? 'Session read complete'
                      : 'Session joins incomplete'}{' '}
                    · {t.sessions.joined} joined sessions ·{' '}
                    {t.sessions.children} children · {t.sessions.missingParents}{' '}
                    missing parents · {t.sessions.missingRunId} without run
                    identity · {t.sessions.outsideCohort} outside this admission
                    cohort. {t.sessions.attemptsWithoutSessions} attempts have
                    no observed session.
                  </Text>
                ) : (
                  <Text size="sm">Session telemetry unavailable.</Text>
                )}
                <Text size="sm">
                  Executor exit observed after provider start for{' '}
                  {t.executionExitObserved} of {t.terminalAttempts} terminal
                  attempts. Missing observations stay unknown; settlement and
                  delivery clocks do not prove physical exit.
                </Text>
                {t.archivePricing && (
                  <Text size="sm">
                    Archive cost coverage, including CLI and carry-over
                    sessions: {t.archivePricing.unpriced} of{' '}
                    {t.archivePricing.sessions} unpriced;{' '}
                    {t.archivePricing.withoutPR} without qualified PR
                    attribution. Cumulative session costs are not attempt
                    invoices.
                  </Text>
                )}
                {t.rows.map((row) => (
                  <Group key={row.runId} gap="xs">
                    <Link prefetch={false} href={row.href}>
                      {row.runId}
                    </Link>
                    <Text size="sm">
                      {row.role} · {row.outcome} ·{' '}
                      {row.sessions === undefined
                        ? 'sessions unavailable'
                        : `${row.sessions.length} sessions`}
                    </Text>
                    {row.pr && (
                      <a
                        href={`https://github.com/${row.pr.repo}/pull/${row.pr.number}${row.headReceipt?.review ? '#pullrequestreview-' + row.headReceipt.review : ''}`}
                      >
                        {row.pr.repo}#{row.pr.number} @{' '}
                        {row.pr.head.slice(0, 7)}
                      </a>
                    )}
                    {row.settledAt && (
                      <Text size="sm">
                        Settled <PacificTime value={row.settledAt} />
                      </Text>
                    )}
                    {row.executorExitObservedAt && (
                      <Text size="sm">
                        Exit observed{' '}
                        <PacificTime value={row.executorExitObservedAt} />
                      </Text>
                    )}
                  </Group>
                ))}
              </Stack>
            );
          })()
        ) : (
          <Text>Execution trajectories unavailable.</Text>
        )}
      </OpsPanel>
      <Receipts
        title="Unfinished follow-ups"
        rows={rows.filter((row) => !succeeded(row))}
      />
      <Receipts title="Verified and recovered" rows={rows.filter(succeeded)} />
    </div>
  );
}

export default consolePage({
  current: 'work',
  title: 'Performance',
  access: 'signed-in',
  render({ session }) {
    return {
      subtitle: 'Factory delivery, regression capture and recovery',
      body: (
        <>
          <WorkSubnav current="performance" />
          {session.user?.isAdmin === true ? (
            <ConsoleWorkspace ariaLabel="Factory Performance">
              <Performance />
            </ConsoleWorkspace>
          ) : (
            <ConsoleMessage ariaLabel="Performance access">
              <p>Admin access is required to view Factory Performance.</p>
            </ConsoleMessage>
          )}
        </>
      ),
    };
  },
});
