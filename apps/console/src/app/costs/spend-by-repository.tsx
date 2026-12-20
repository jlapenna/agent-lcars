import {
  Stack,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

import type { RepositorySpend } from '../../lib/session-spend-by-repo';
import { DataTable } from '../data-table';
import { formatCost } from '../format';
import { OpsPanel } from '../ops-primitives';

function money(usd: number | undefined, estimated = false): string {
  if (usd === undefined) return '—';
  return `${formatCost(usd)}${estimated ? ' est.' : ''}`;
}

/**
 * "Spend by repository" (design/fleet-console.html#costs): today and
 * seven-day known spend per repository, the seven-day share as a meter, the
 * session count and the spend per session. Seven-day figures are withheld,
 * not undercounted, when the selected window is shorter than seven days.
 */
/** `owner/name`, breakable after the slash rather than mid-word. */
function RepoName({ repo }: { repo: string }) {
  const slash = repo.indexOf('/');
  if (slash < 0) return <>{repo}</>;
  return (
    <>
      {repo.slice(0, slash + 1)}
      <wbr />
      {repo.slice(slash + 1)}
    </>
  );
}

type RepositoryRow = RepositorySpend['rows'][number];

/** The seven-day share as a meter beside its amount. */
function SevenDayBar({ row, max }: { row: RepositoryRow; max: number }) {
  const share = max > 0 ? (row.sevenDayUsd / max) * 100 : 0;
  return (
    <div className="spend-by-repo__bar">
      <div
        className="spend-by-repo__meter"
        role="img"
        aria-label={`${Math.round(share)}% of the largest repository`}
      >
        <i style={{ width: `${share}%` }} />
      </div>
      <span>{money(row.sevenDayUsd, row.estimated)}</span>
    </div>
  );
}

export function SpendByRepository({ spend }: { spend: RepositorySpend }) {
  const max = Math.max(0, ...spend.rows.map((row) => row.sevenDayUsd));
  const unavailable = spend.sevenDayUnavailable;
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
              <TableTr key={row.repo} data-testid={`repo-spend-${row.repo}`}>
                <TableTd className="spend-by-repo__repo">
                  <RepoName repo={row.repo} />
                </TableTd>
                <TableTd className="data-table__num">
                  {spend.todayUnavailable
                    ? '—'
                    : money(row.todayUsd, row.estimated)}
                </TableTd>
                <TableTd className="spend-by-repo__week">
                  {unavailable ? '—' : <SevenDayBar row={row} max={max} />}
                </TableTd>
                <TableTd className="data-table__num">
                  {unavailable ? '—' : row.sessions7d}
                  {!unavailable && row.unpriced > 0 && (
                    <Text span size="xs" c="dimmed">
                      {' '}
                      ({row.unpriced} unpriced)
                    </Text>
                  )}
                </TableTd>
                <TableTd className="data-table__num">
                  {unavailable ? '—' : money(row.perSessionUsd, row.estimated)}
                </TableTd>
              </TableTr>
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
            <article
              key={row.repo}
              role="listitem"
              className="spend-by-repo__card"
            >
              <span className="spend-by-repo__repo">
                <RepoName repo={row.repo} />
              </span>
              {unavailable ? null : <SevenDayBar row={row} max={max} />}
              <Text size="xs" c="dimmed">
                today{' '}
                {spend.todayUnavailable
                  ? '—'
                  : money(row.todayUsd, row.estimated)}
                {unavailable
                  ? ' · seven-day figures unavailable'
                  : ` · ${row.sessions7d} sessions${row.unpriced > 0 ? ` (${row.unpriced} unpriced)` : ''} · ${money(row.perSessionUsd, row.estimated)} / session`}
              </Text>
            </article>
          ))}
        </Stack>
      )}
    </OpsPanel>
  );
}
