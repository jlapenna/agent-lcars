import {
  Stack,
  TableTbody,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

import type { RepositorySpend } from '../../lib/session-spend-by-repo';
import { DataTable } from '../data-table';
import { formatCost } from '../format';
import { OpsPanel } from '../ops-primitives';
import { LedgerRow } from './ledger-tables';

function money(usd: number | undefined): string {
  return usd === undefined ? '—' : formatCost(usd);
}

/**
 * "Spend by repository" (design/fleet-console.html#costs): today and
 * seven-day known spend per repository, the seven-day share as a meter, the
 * session count and the spend per session. Seven-day figures are withheld,
 * not undercounted, when the selected window is shorter than seven days.
 */
export function SpendByRepository({ spend }: { spend: RepositorySpend }) {
  const max = Math.max(0, ...spend.rows.map((row) => row.sevenDayUsd));
  const unavailable = spend.sevenDayUnavailable;
  const repository = (row: RepositorySpend['rows'][number]) => ({
    repository: row,
    todayUnavailable: spend.todayUnavailable,
    sevenDayUnavailable: unavailable,
    max,
  });
  return (
    <OpsPanel
      title="Spend by repository"
      count={`${spend.todayUnavailable ? '—' : money(spend.todayUsd)} today`}
      meta={`${
        spend.todayUnavailable
          ? 'today unavailable · window under 1 day · '
          : ''
      }${
        unavailable
          ? '7-day total unavailable · window under 7 days'
          : `7-day total ${money(spend.sevenDayUsd)}`
      } · UTC day`}
      className="spend-by-repo"
      data-testid="spend-by-repository"
    >
      {spend.rows.length === 0 ? (
        <Text c="dimmed" size="sm" py="sm">
          No sessions with activity in the last seven days.
        </Text>
      ) : (
        <DataTable minWidth={560} visibleFrom="sm">
          <TableThead>
            <TableTr>
              <TableTh>Repository</TableTh>
              <TableTh className="data-table__num">Today</TableTh>
              <TableTh>7 days</TableTh>
              <TableTh className="data-table__num">Sessions · 7d</TableTh>
              <TableTh className="data-table__num">Per session</TableTh>
            </TableTr>
          </TableThead>
          <TableTbody>
            {spend.rows.map((row) => (
              <LedgerRow key={row.repo} form="table" {...repository(row)} />
            ))}
          </TableTbody>
        </DataTable>
      )}
      {spend.rows.length > 0 && (
        <Stack
          gap={0}
          hiddenFrom="sm"
          role="list"
          aria-label="Spend by repository"
        >
          {spend.rows.map((row) => (
            <LedgerRow key={row.repo} form="card" {...repository(row)} />
          ))}
        </Stack>
      )}
    </OpsPanel>
  );
}
