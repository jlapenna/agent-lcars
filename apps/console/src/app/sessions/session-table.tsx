import {
  Stack,
  TableTbody,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

import type { SessionRow as ArchivedSession } from '../../lib/session-archive';
import { DataTable } from '../data-table';
import { SessionRow } from '../session-row';

/** The archive's columns, in order (design/fleet-console.html#sessions). */
export const SESSION_COLUMNS = [
  'Session',
  'Issue',
  'Agent',
  'Outcome',
  'Duration',
  'Tokens',
  'Started',
] as const;

/**
 * The archive table as design/fleet-console.html#sessions draws it:
 * Session · Issue · Agent · Outcome · Duration · Tokens · Started. Model,
 * route, backend, turns and cost are the session's detail, one
 * click away on its row title. Below `sm` the same rows become cards.
 */
export function SessionTable({
  rows,
  fixedColumns = false,
  find,
}: {
  rows: ArchivedSession[];
  /** The active FIND, so a matched older PR stays among the shown links. */
  find?: string;
  /** The by-issue view's group tables: fixed shared columns that fit the
   * panel rather than scrolling, so one header strip aligns with all. */
  fixedColumns?: boolean;
}) {
  if (rows.length === 0) {
    return (
      <Text size="sm" c="dimmed" data-testid="session-table-empty">
        No sessions in this window.
      </Text>
    );
  }

  return (
    <>
      <Stack gap={0} hiddenFrom="sm" data-testid="session-cards">
        {rows.map((row) => (
          <SessionRow key={row.sessionId} form="card" session={row} />
        ))}
      </Stack>

      <DataTable minWidth={fixedColumns ? 0 : 820} visibleFrom="sm">
        <colgroup>
          {SESSION_COLUMNS.map((column) => (
            <col key={column} />
          ))}
        </colgroup>
        <TableThead>
          <TableTr>
            {SESSION_COLUMNS.map((column, index) => (
              <TableTh
                key={column}
                className={index >= 4 ? 'data-table__num' : undefined}
              >
                {column}
              </TableTh>
            ))}
          </TableTr>
        </TableThead>
        <TableTbody>
          {rows.map((row) => (
            <SessionRow
              key={row.sessionId}
              form="table"
              session={row}
              find={find}
            />
          ))}
        </TableTbody>
      </DataTable>
    </>
  );
}
