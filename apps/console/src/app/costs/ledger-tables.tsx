import {
  Anchor,
  Group,
  Stack,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';
import type { ReactNode } from 'react';

import { repoItemKey } from '../../lib/github-client';
import type {
  IssueLedgerRow,
  LedgerTotals,
  SessionLedger,
  WeekLedgerRow,
} from '../../lib/session-ledger';
import type { SpendBreakdown } from '../../lib/session-spend';
import type { RepositorySpendRow } from '../../lib/session-spend-by-repo';
import { RepoBadge } from '../agent-activity-panel';
import { DataTable } from '../data-table';
import { formatCost } from '../format';
import { OpsPanel } from '../ops-primitives';
import { RemainderDisclosure } from '../remainder-disclosure';

/** Cost cell contents for a ledger row - `~$1.23` when the total includes
 * at least one published-rate estimate (see LedgerTotals.costEstimated's
 * doc comment) rather than being entirely recorded costs, so a maintainer
 * doesn't mistake an estimate for a metered dollar figure at a glance. */
function CostCell({ row }: { row: LedgerTotals }) {
  if (row.costUsd === undefined) {
    return <>—</>;
  }
  const cost = formatCost(row.costUsd);
  if (row.costEstimated) {
    return (
      <span
        className="estimated-value"
        aria-label={`Estimated cost ${cost}`}
        title="Estimated from published model rates"
      >
        <span aria-hidden="true">~</span>
        {cost}
        <span className="estimated-value__label" aria-hidden="true">
          est.
        </span>
      </span>
    );
  }
  return <>{cost}</>;
}

/** Each ledger is already fully sorted (cost desc, then tokens desc) by
 * aggregateSessionLedger. A busy multi-week archive can have far more
 * distinct issues/weeks than are useful to scan at once, so each panel
 * shows the top rows and keeps the rest one disclosure away. */
const MAX_LEDGER_ROWS = 15;

/** Issue rows the disclosure carries before it links to the full ledger.
 * Every disclosed row ships in the page payload twice (table and phone
 * list), whether or not the reader opens it: a 14-day window's ~600 issues
 * made Costs a 1.2 MB navigation. */
export const MAX_DISCLOSED_ISSUE_ROWS = 85;

/** React key for an issue-ledger row - the bare issue number collides once
 * two watched repos can each have their own #42 (same class of bug Codex
 * caught in the board's row keys, #18); 'no-issue' is already a unique
 * literal on its own, so it's returned as-is. */
function issueRowKey(row: IssueLedgerRow): string | number {
  return row.issueNumber === 'no-issue' || !row.repo
    ? row.issueNumber
    : repoItemKey(row.repo, row.issueNumber);
}

function IssueCell({ row }: { row: IssueLedgerRow }) {
  if (row.issueNumber === 'no-issue') {
    return (
      <Text size="sm" c="dimmed">
        no issue
      </Text>
    );
  }
  if (!row.repo) {
    return <Text size="sm">#{row.issueNumber}</Text>;
  }
  const repo = row.repo;
  return (
    <Group
      gap={6}
      wrap="wrap"
      className="ledger-issue-identity"
      title={`${repo.owner}/${repo.name}`}
    >
      <Anchor
        href={`https://github.com/${repo.owner}/${repo.name}/issues/${row.issueNumber}`}
        target="_blank"
        rel="noreferrer"
        size="sm"
      >
        GitHub #{row.issueNumber}
      </Anchor>
      <RepoBadge repo={repo} />
    </Group>
  );
}

/** The seven-day share as a meter beside its amount. */
function SevenDayBar({ row, max }: { row: RepositorySpendRow; max: number }) {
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

function money(usd: number | undefined, estimated = false): string {
  if (usd === undefined) return '—';
  return `${formatCost(usd)}${estimated ? ' est.' : ''}`;
}

/** " partial" when unpriced sessions or unresolved PRs leave a breakdown's
 * per-PR cost incomplete. */
function partial(row: SpendBreakdown): string {
  return row.unpricedSessions || row.unknownPRs || row.unqualifiedPRReferences
    ? ' partial'
    : '';
}

/**
 * The one spend row (docs/console-information-architecture.md, "Rows,
 * tables, panels and status marks"). Every Costs spend list draws it, a
 * `table` row from `sm` up and a `card` below, and picks its fields by the
 * spend view it holds:
 *
 * - `issue` and `week`, the session ledger's rows (By issue, By week).
 *   Below `sm` both drop exactly one column - Turns, the least useful on a
 *   phone and one tap away on the session table - and keep Sessions,
 *   cost-weighted tokens and Cost: what a maintainer scans a budget ledger
 *   for is a dollar figure (#203) and the volume behind it. The two trim
 *   alike; they drifted for one commit when the week list gained tokens
 *   (#1867). "Cost-weighted" is spelled out because cache reads count 0.1x
 *   and cache writes 1.25x (see totalTokens). The card's wrapper carries
 *   `min-width: 0; flex: 1 1 auto`, so its secondary line wraps rather than
 *   pushing the page sideways at 360px.
 * - `breakdown`, a spend breakdown's group (By pipeline, By requested
 *   model, By resolved model).
 * - `repository`, Spend by repository's row, with the panel's today and
 *   seven-day availability and the largest seven-day spend its meter
 *   scales to.
 */
export type LedgerRowProps =
  | { form: 'table' | 'card'; issue: IssueLedgerRow }
  | { form: 'table' | 'card'; week: WeekLedgerRow }
  | { form: 'table' | 'card'; breakdown: SpendBreakdown }
  | {
      form: 'table' | 'card';
      repository: RepositorySpendRow;
      todayUnavailable: boolean;
      sevenDayUnavailable: boolean;
      max: number;
    };

export function LedgerRow(props: LedgerRowProps) {
  if ('repository' in props) return <RepositorySpendRowView {...props} />;
  if ('breakdown' in props) {
    return props.form === 'table' ? (
      <BreakdownTableRow row={props.breakdown} />
    ) : (
      <BreakdownCard row={props.breakdown} />
    );
  }
  const row = 'issue' in props ? props.issue : props.week;
  const identity =
    'issue' in props ? (
      <div className="ledger-card__identity">
        <IssueCell row={props.issue} />
      </div>
    ) : (
      <Text fw={600}>{props.week.isoWeek}</Text>
    );
  const testId = 'issue' in props ? 'ledger-issue-row' : 'ledger-week-row';
  if (props.form === 'table') {
    return (
      <TableTr data-testid={testId}>
        <TableTd>
          {'issue' in props ? (
            <IssueCell row={props.issue} />
          ) : (
            props.week.isoWeek
          )}
        </TableTd>
        <TableTd className="data-table__num">{row.sessions}</TableTd>
        <TableTd className="data-table__num">{row.turns}</TableTd>
        <TableTd className="data-table__num">
          {row.tokens.toLocaleString('en-US')}
        </TableTd>
        <TableTd className="data-table__num">
          <CostCell row={row} />
        </TableTd>
      </TableTr>
    );
  }
  return (
    <div
      className="ledger-card"
      role="listitem"
      data-testid={`${testId}-compact`}
    >
      <div className="ledger-card__primary">
        {identity}
        <Text size="xs" c="dimmed">
          {row.sessions} session{row.sessions === 1 ? '' : 's'} ·{' '}
          {row.tokens.toLocaleString('en-US')} cost-weighted tokens
        </Text>
      </div>
      <Text className="ledger-card__cost">
        <CostCell row={row} />
      </Text>
    </div>
  );
}

function BreakdownTableRow({ row }: { row: SpendBreakdown }) {
  return (
    <TableTr data-testid={`spend-breakdown-row-${row.key}`}>
      <TableTd>
        <span className="spend-identity">{row.key}</span>
      </TableTd>
      <TableTd className="data-table__num">{row.sessions}</TableTd>
      <TableTd className="data-table__num">
        {money(row.reportedCostUsd)}
      </TableTd>
      <TableTd className="data-table__num">
        {money(row.estimatedCostUsd)}
      </TableTd>
      <TableTd className="data-table__num">{row.unpricedSessions}</TableTd>
      <TableTd className="data-table__num">
        {row.mergedPRs}
        {row.unknownPRs || row.unqualifiedPRReferences ? (
          <span className="data-table__aside">
            {' '}
            · {row.unknownPRs} unknown · {row.unqualifiedPRReferences}{' '}
            unqualified
          </span>
        ) : null}
      </TableTd>
      <TableTd className="data-table__num">
        {money(row.costPerMergedDeliverableUsd)}
        {row.costEstimated ? ' est.' : ''}
        {partial(row)}
      </TableTd>
    </TableTr>
  );
}

function BreakdownCard({ row }: { row: SpendBreakdown }) {
  return (
    <div
      className="ledger-card"
      role="listitem"
      data-testid={`spend-breakdown-card-${row.key}`}
    >
      <div className="ledger-card__primary">
        <Text fw={600} className="spend-identity">
          {row.key}
        </Text>
        <Text size="xs" c="dimmed">
          {row.sessions} sessions · reported {money(row.reportedCostUsd)} ·
          estimated {money(row.estimatedCostUsd)} · {row.unpricedSessions}{' '}
          unpriced
        </Text>
        <Text size="xs" c="dimmed">
          {row.mergedPRs} merged PRs · {row.unknownPRs} unknown ·{' '}
          {row.unqualifiedPRReferences} unqualified references ·{' '}
          {money(row.costPerMergedDeliverableUsd)} / merged PR
          {row.costEstimated ? ' est.' : ''}
          {partial(row)}
        </Text>
      </div>
    </div>
  );
}

function RepositorySpendRowView({
  form,
  repository: row,
  todayUnavailable,
  sevenDayUnavailable: unavailable,
  max,
}: Extract<LedgerRowProps, { repository: RepositorySpendRow }>) {
  const today = todayUnavailable ? '—' : money(row.todayUsd, row.estimated);
  if (form === 'card') {
    return (
      <div role="listitem" className="spend-by-repo__card">
        <span className="spend-by-repo__repo">
          <RepoName repo={row.repo} />
        </span>
        {unavailable ? null : <SevenDayBar row={row} max={max} />}
        <Text size="xs" c="dimmed">
          today {today}
          {unavailable
            ? ' · seven-day figures unavailable'
            : ` · ${row.sessions7d} sessions${row.unpriced > 0 ? ` (${row.unpriced} unpriced)` : ''} · ${money(row.perSessionUsd, row.estimated)} / session`}
        </Text>
      </div>
    );
  }
  return (
    <TableTr data-testid={`repo-spend-${row.repo}`}>
      <TableTd className="spend-by-repo__repo">
        <RepoName repo={row.repo} />
      </TableTd>
      <TableTd className="data-table__num">{today}</TableTd>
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
  );
}

/** `sm` and up: a ledger's full breakdown (Issue or Week, Sessions, Turns,
 * Cost-weighted tokens, Cost) in its own scroll container (#3107), so an
 * unusually wide issue column never pushes the page body sideways. */
function LedgerTable({
  label,
  children,
}: {
  label: 'Issue' | 'Week';
  children: ReactNode;
}) {
  return (
    <DataTable
      minWidth={640}
      visibleFrom="sm"
      scrollLabel={`Costs by ${label.toLowerCase()}`}
    >
      <TableThead>
        <TableTr>
          <TableTh>{label}</TableTh>
          <TableTh className="data-table__num">Sessions</TableTh>
          <TableTh className="data-table__num">Turns</TableTh>
          <TableTh className="data-table__num">Cost-weighted tokens</TableTh>
          <TableTh className="data-table__num">Cost</TableTh>
        </TableTr>
      </TableThead>
      <TableTbody>{children}</TableTbody>
    </DataTable>
  );
}

/** Below `sm`: the same rows as `card`s. */
export function LedgerCards({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="ledger-cards" role="list" aria-label={label}>
      {children}
    </div>
  );
}

function IssueLedger({ rows }: { rows: IssueLedgerRow[] }) {
  return (
    <>
      <LedgerTable label="Issue">
        {rows.map((row) => (
          <LedgerRow key={issueRowKey(row)} form="table" issue={row} />
        ))}
      </LedgerTable>
      <LedgerCards label="Costs by issue">
        {rows.map((row) => (
          <LedgerRow key={issueRowKey(row)} form="card" issue={row} />
        ))}
      </LedgerCards>
    </>
  );
}

function WeekLedger({ rows }: { rows: WeekLedgerRow[] }) {
  return (
    <>
      <LedgerTable label="Week">
        {rows.map((row) => (
          <LedgerRow key={row.isoWeek} form="table" week={row} />
        ))}
      </LedgerTable>
      <LedgerCards label="Costs by week">
        {rows.map((row) => (
          <LedgerRow key={row.isoWeek} form="card" week={row} />
        ))}
      </LedgerCards>
    </>
  );
}

/**
 * The cost/token ledger for the session set currently in view - same data
 * as the table below it, just rolled up two ways (per issue, per ISO week)
 * so a maintainer can spot where budget is going without adding a session
 * up by hand. `costUsd` sums each bucket's sessions' recorded costs where
 * present, falling back to a published-rate estimate from model + tokens
 * otherwise (see session-ledger.ts's `docCost`) - a session with neither
 * (no model recorded, or an unrecognized one) still contributes nothing,
 * so a bucket mixing priced and unpriced sessions still shows a (partial)
 * total rather than an em-dash, called out by the footnote below rather
 * than tracked per-row. `~$…` (CostCell, driven by `costEstimated`) marks a
 * total that includes at least one estimate rather than being entirely
 * recorded costs. The visible `est.` label and accessible name mean that
 * distinction is not carried by the symbolic tilde alone.
 */
export function LedgerTables({
  ledger,
  showAllIssues = false,
  showAllIssuesHref,
}: {
  ledger: SessionLedger;
  /** Disclose every issue instead of the first {@link MAX_DISCLOSED_ISSUE_ROWS}. */
  showAllIssues?: boolean;
  /** Where "Show all" leads; without it the disclosure carries every issue. */
  showAllIssuesHref?: string;
}) {
  if (ledger.byIssue.length === 0 && ledger.byWeek.length === 0) {
    return null;
  }

  const byIssue = ledger.byIssue.slice(0, MAX_LEDGER_ROWS);
  const remainingIssues = ledger.byIssue.slice(MAX_LEDGER_ROWS);
  const moreIssues =
    showAllIssues || showAllIssuesHref === undefined
      ? remainingIssues
      : remainingIssues.slice(0, MAX_DISCLOSED_ISSUE_ROWS);
  const omittedIssues = remainingIssues.length - moreIssues.length;
  const byWeek = ledger.byWeek.slice(0, MAX_LEDGER_ROWS);
  const moreWeeks = ledger.byWeek.slice(MAX_LEDGER_ROWS);

  return (
    <Stack gap={0} data-testid="session-ledger">
      <div className="ledger-grid">
        <OpsPanel
          title="By issue"
          count={ledger.byIssue.length}
          meta="sessions · turns · cost"
          className="ledger-section"
          aria-label="By issue"
        >
          <IssueLedger rows={byIssue} />
          <RemainderDisclosure
            shown={byIssue.length}
            total={ledger.byIssue.length}
            noun="issues"
            open={showAllIssues}
            data-testid="ledger-issue-remainder"
          >
            <IssueLedger rows={moreIssues} />
            {omittedIssues > 0 && showAllIssuesHref !== undefined && (
              <Anchor
                href={showAllIssuesHref}
                size="sm"
                className="show-all-link"
                data-testid="ledger-issue-show-all"
              >
                Show all {ledger.byIssue.length} issues ({omittedIssues} more)
              </Anchor>
            )}
          </RemainderDisclosure>
        </OpsPanel>
        <OpsPanel
          title="By week"
          count={ledger.byWeek.length}
          meta="ISO weeks"
          className="ledger-section"
          aria-label="By week"
        >
          <WeekLedger rows={byWeek} />
          <RemainderDisclosure
            shown={byWeek.length}
            total={ledger.byWeek.length}
            noun="weeks"
            data-testid="ledger-week-remainder"
          >
            <WeekLedger rows={moreWeeks} />
          </RemainderDisclosure>
        </OpsPanel>
      </div>
      <Text size="xs" c="dimmed" className="ledger-note">
        Costs use recorded spend when available; <code>est.</code> uses
        published model rates. Unpriced sessions are excluded, so a mixed bucket
        can still be partial.
      </Text>
    </Stack>
  );
}
