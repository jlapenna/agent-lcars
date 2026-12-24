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

import type { Outcome } from '@/lib/factory';
import { recentFactory } from '@/lib/factory-store';
import { getSessionArchive } from '@/lib/session-archive';

import { ConsoleMessage } from '../../console-message';
import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { DataTable } from '../../data-table';
import { OpsPanel, StateMark, UNAVAILABLE } from '../../ops-primitives';
import { WorkSubnav } from '../work-subnav';
import { metrics, week } from './metrics';

type Summary = ReturnType<typeof metrics>;
const currentPeriod = 'Last 7 days';
const previousPeriod = 'Previous 7 days';
const pct = (n?: number) => (n === undefined ? UNAVAILABLE : n + '%');
function values(s: Summary) {
  return [
    [
      'Cost per verified delivery',
      s.cost === undefined ? UNAVAILABLE : '$' + s.cost.toFixed(2),
      s.priced +
        ' of ' +
        s.verified +
        ' priced · $' +
        s.estimated.toFixed(2) +
        ' estimated total',
    ],
    [
      'First-attempt success',
      pct(s.first),
      s.deliveries + ' reviewed deliveries',
    ],
    [
      'Acceptance coverage',
      pct(s.coverage),
      s.passed + ' of ' + s.total + ' criteria',
    ],
    [
      'Human interventions per delivery',
      s.interventions?.toFixed(2) ?? UNAVAILABLE,
      'Formal change requests',
    ],
    ['Recurring defects', pct(s.recurrence), s.diagnosed + ' diagnosed groups'],
    ['Autonomous recovery', pct(s.recovery), s.groups + ' failure groups'],
  ] as const;
}

function Receipt({ row }: { row: Outcome }) {
  const done = row.state === 'recovered' || row.state === 'verified';
  return (
    <Stack gap={4} className="ops-wrap">
      <Group gap="xs">
        <StateMark tone={done ? 'ok' : row.due ? 'busy' : 'warn'}>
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
            {row.verification && (
              <Link prefetch={false} href={'/work/' + row.verification}>
                Verification
              </Link>
            )}
            {row.regression && (
              <Link prefetch={false} href={'/work/' + row.regression}>
                Regression
              </Link>
            )}
            {row.correction && (
              <Link prefetch={false} href={'/work/' + row.correction}>
                Correction
              </Link>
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
      {row.kind === 'delivery' && Boolean(row.tests?.length) && (
        <details>
          <summary>Agent-reported test results</summary>
          {row.tests?.map((t) => (
            <Text key={t.index} size="sm">
              {t.status} · {t.source} · {t.test}
            </Text>
          ))}
        </details>
      )}
    </Stack>
  );
}

async function Performance() {
  const now = Date.now();
  const sample = await recentFactory(now).catch(() => null);
  if (!sample)
    return (
      <OpsPanel title="Factory records unavailable">
        Could not load outcomes.
      </OpsPanel>
    );
  const rows = sample.rows.filter(
    (r) => r.kind === 'delivery' || r.members.length > 1,
  );
  if (!rows.length)
    return (
      <OpsPanel title="No outcomes yet">
        New merged reviews and recurring scheduled failures appear here after
        maintenance.
      </OpsPanel>
    );
  const archive = await getSessionArchive(
    { days: 14 },
    { includeSpend: true },
  ).catch(() => undefined);
  const spend = archive?.spend?.deliverables ?? [];
  const current = values(metrics(rows, spend, now));
  const previous = values(metrics(rows, spend, now - week));
  return (
    <div className="ops-stack">
      <OpsPanel title="Delivery and recovery" meta="Rolling seven-day periods">
        <Stack gap="sm">
          {sample.limited && (
            <Text>
              Partial sample · latest 500 records including single failures.
            </Text>
          )}
          {(!archive?.spend ||
            archive.spend.coverageLimited ||
            archive.warnings.length > 0) && (
            <Text>Cost data is incomplete.</Text>
          )}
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
            Verified deliveries passed all criteria. First-attempt success also
            requires approval on the first marked review. Costs use attributed
            session shares. Recurrence counts matching failure signatures on
            earlier UTC days in this sample. A dash means insufficient evidence.
          </Text>
        </Stack>
      </OpsPanel>
      <OpsPanel title="Follow-ups" count={rows.length} meta="Last 14 days">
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
    </div>
  );
}

export default consolePage({
  current: 'work',
  title: 'Performance',
  access: 'signed-in',
  render({ session }) {
    return {
      subtitle: 'Factory verification, regression capture and recovery',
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
