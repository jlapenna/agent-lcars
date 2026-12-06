import { NextResponse } from 'next/server';

import { auth } from '@/auth';
import { archiveWindowLabel } from '@/lib/archive-window';
import { ledgerCsv } from '@/lib/ledger-csv';
import { getSessionArchive } from '@/lib/session-archive';

import { parseCostsQuery } from '../costs-query';

/** "Export ledger": the cost ledger for the same window and filters as
 * /costs, as a CSV download. Admin-only like the page. */
export async function GET(request: Request): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // Next page filters take the first occurrence of a repeated parameter.
  const params = Object.fromEntries(
    [...new URL(request.url).searchParams].reverse(),
  );
  const query = parseCostsQuery(params);
  const { ledger, warnings } = await getSessionArchive(query);
  return new NextResponse(ledgerCsv(ledger), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="lcars-cost-ledger-${archiveWindowLabel(query.days)}.csv"`,
      'Cache-Control': 'no-store',
      ...(warnings.length > 0 && {
        'X-Ledger-Warnings': String(warnings.length),
      }),
    },
  });
}
