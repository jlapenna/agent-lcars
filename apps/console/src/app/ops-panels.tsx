import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';
import { Anchor } from '@mantine/core';
import type { ReactNode } from 'react';

import {
  type AgentRun,
  groupLiveRunsByIssue,
  type QueueRunSummary,
} from '../lib/agent-activity';
import type { CliSession } from '../lib/cli-sessions';
import { itemHref } from '../lib/item-href';
import { deriveActivityMetrics, deriveLogicalWork } from '../lib/logical-work';
import { classifyAgentRun } from '../lib/run-classification';
import { repoKey } from '../lib/watched-repo';
import {
  duplicatePipelineSummary,
  QueueHealthAlert,
  type RunItemRef,
} from './agent-activity-panel';
import type { DispatchFigures } from './bridge-readouts';
import { DataTable } from './data-table';
import { DecisionSlaMeta, DecisionWaiting } from './decision-waiting';
import { formatDuration } from './format';
import { MobileHistoryDisclosure } from './mobile-history-disclosure';
import { OpsPanel, Sparkline, UNAVAILABLE } from './ops-primitives';
import { RelativeTime } from './relative-time';
import { DispatchRow, FinishedRunRow } from './run-rows';
import { SessionRow } from './session-row';

export {
  formatTokens,
  Meter,
  OpsPanel,
  StateMark,
  UNAVAILABLE,
} from './ops-primitives';
export { RunnerFleetPanel } from './runner-fleet-panel';

/**
 * The operations panels of design/fleet-console.html: Active dispatches,
 * Recent completions, CLI sessions and Runner fleet. Bridge, Sessions and
 * Shuttlebay compose them; each renders real data, and an element with no
 * source in this console says so instead of showing a number.
 */

// ---- Active dispatches ----

/** How many logical tasks the shown live runs work and how many of those
 * runs are queued or running, beside the fleet-wide queue by lifecycle stage:
 * a duplicate attempt is a second run, never a second task (#306). The run
 * counts follow the panel's own filters (repository, agent, find). The queue
 * is unknown, not empty, when its read failed. */
function LifecycleLine({
  liveRuns,
  queue,
  unavailable,
}: {
  liveRuns: AgentRun[];
  queue?: QueueRunSummary;
  /** The live-run read failed: the run counts are unknown, not zero. */
  unavailable: boolean;
}) {
  const { work } = deriveLogicalWork({ runs: liveRuns, taskMeta: new Map() });
  const { logicalTaskCount, queuedRuns, runningRuns } = deriveActivityMetrics(
    work,
    liveRuns,
  );
  const count = (n: number, noun: string) =>
    unavailable
      ? `${UNAVAILABLE} ${noun}s`
      : `${n} ${noun}${n === 1 ? '' : 's'}`;
  return (
    <p className="ops-dim" data-testid="dispatch-lifecycle">
      <span data-testid="metric-logical-tasks">
        {count(logicalTaskCount, 'task')} in flight
      </span>
      {' · '}
      <span data-testid="metric-queued-attempts">
        {count(queuedRuns, 'queued run')}
      </span>
      {' · '}
      <span data-testid="metric-running-attempts">
        {count(runningRuns, 'running run')}
      </span>
      {' · '}
      {queue ? (
        <span data-testid="queue-lifecycle">
          {queue.queued} queued · {queue.claimed} claimed · {queue.running}{' '}
          running
        </span>
      ) : (
        'queue unavailable'
      )}
    </p>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** One figure under the lifecycle line, with its 30-minute history or the
 * unavailable mark in the sparkline's place. */
function DispatchFigure({
  testId,
  label,
  value,
  detail,
  spark,
  sparkLabel,
  sparkUnavailable,
}: {
  testId: string;
  label: string;
  value: ReactNode;
  detail: ReactNode;
  spark?: readonly number[];
  sparkLabel: string;
  sparkUnavailable: string;
}) {
  return (
    <div data-testid={testId}>
      <div className="lcars-eyebrow">{label}</div>
      <div className="ops-telemetry__value">{value}</div>
      <div className="ops-telemetry__detail">{detail}</div>
      {spark ? (
        <Sparkline values={spark} label={sparkLabel} />
      ) : (
        <span
          className="ops-unavailable"
          role="img"
          aria-label={`${sparkLabel}: ${sparkUnavailable}`}
          title={`${sparkLabel}: ${sparkUnavailable}`}
        >
          {UNAVAILABLE}
        </span>
      )}
    </div>
  );
}

/** Queue depth and agents running in the panel's scope, with their
 * 30-minute histories (docs/console-information-architecture.md,
 * "Figures"). A failed read shows the unavailable mark, never 0. */
function DispatchTelemetry({
  figures,
  historyNote,
}: {
  figures: DispatchFigures;
  /** Why the history is missing when the figures are not. */
  historyNote: string;
}) {
  const { queueDepth, agentsRunning, history } = figures;
  return (
    <div
      className="ops-telemetry ops-telemetry--lead"
      data-testid="dispatch-telemetry"
    >
      <DispatchFigure
        testId="dispatch-queue-depth"
        label="Queue depth"
        value={
          <span data-testid="metric-queue-depth">
            {queueDepth ? queueDepth.count : UNAVAILABLE}
          </span>
        }
        detail={
          queueDepth
            ? `${queueDepth.claimed} claimed${
                queueDepth.oldestSeconds === undefined
                  ? ''
                  : ` · oldest ${formatDuration(queueDepth.oldestSeconds)}`
              }`
            : 'live runs unavailable'
        }
        spark={history?.queued}
        sparkLabel="Queue depth, last 30 minutes"
        sparkUnavailable={historyNote}
      />
      <DispatchFigure
        testId="dispatch-agents-running"
        label="Agents running"
        value={
          <span data-testid="metric-agents-running">
            {agentsRunning ? agentsRunning.count : UNAVAILABLE}
          </span>
        }
        detail={
          figures.runningRuns === undefined ? (
            'live runs unavailable'
          ) : (
            <>
              <span data-testid="metric-agents-running-runs">
                {plural(figures.runningRuns, 'running run')}
              </span>
              {' · '}
              {agentsRunning
                ? `${plural(agentsRunning.cliSessions, 'CLI session')}${
                    agentsRunning.byAgent ? ` · ${agentsRunning.byAgent}` : ''
                  }`
                : 'CLI sessions unavailable'}
            </>
          )
        }
        spark={history?.running}
        sparkLabel="Dispatched agents running, last 30 minutes"
        sparkUnavailable={historyNote}
      />
    </div>
  );
}

export function ActiveDispatchesPanel({
  liveRuns,
  footer,
  itemsByRunId = {},
  sessionsByRunId = {},
  selectHrefFor,
  previewHrefFor,
  showRunner = false,
  showQueueHealth = true,
  lifecycle,
  testId = 'current-work',
  updatedAt,
  unavailable = false,
}: {
  liveRuns: AgentRun[];
  /** The live-run read failed: counts show the unavailable mark. */
  unavailable?: boolean;
  footer?: ReactNode;
  /** When these runs were read: the mockup's `updated 4 s ago`. */
  updatedAt?: string;
  itemsByRunId?: Record<string, RunItemRef>;
  sessionsByRunId?: Record<string, IssueAgentSessionDoc>;
  selectHrefFor?: (run: AgentRun) => string;
  /** Where a run without an item page previews (`DispatchRow`). */
  previewHrefFor?: (run: AgentRun) => string;
  showRunner?: boolean;
  /** Off where the page already shows the queue-health alert above. */
  showQueueHealth?: boolean;
  /** Shows the lifecycle line: logical tasks in flight beside this fleet-wide
   * queue (#306), kept distinct as `deriveActivityMetrics` defines; then,
   * given `figures`, the panel's queue depth and agents running. */
  lifecycle?: {
    queue?: QueueRunSummary;
    figures?: DispatchFigures;
    /** Why `figures.history` is absent, for its unavailable mark. */
    historyNote?: string;
  };
  testId?: string;
}) {
  const byPipeline = new Map<string, number>();
  for (const run of liveRuns) {
    byPipeline.set(run.pipeline, (byPipeline.get(run.pipeline) ?? 0) + 1);
  }
  const pipelines = [...byPipeline].map(([p, n]) => `${p} ${n}`).join(' · ');
  const columns = showRunner ? 6 : 5;
  return (
    <OpsPanel
      title="Active dispatches"
      count={unavailable ? UNAVAILABLE : liveRuns.length}
      meta={
        pipelines || updatedAt !== undefined ? (
          <>
            {pipelines}
            {updatedAt !== undefined && (
              <>
                {pipelines && ' · '}updated{' '}
                <RelativeTime iso={updatedAt} variant="compact" />
              </>
            )}
          </>
        ) : undefined
      }
      data-testid={testId}
    >
      {showQueueHealth && <QueueHealthAlert liveRuns={liveRuns} />}
      {lifecycle && (
        <LifecycleLine
          liveRuns={liveRuns}
          queue={lifecycle.queue}
          unavailable={unavailable}
        />
      )}
      {lifecycle?.figures && (
        <DispatchTelemetry
          figures={lifecycle.figures}
          historyNote={lifecycle.historyNote ?? 'unavailable'}
        />
      )}
      {liveRuns.length === 0 ? (
        <p className="ops-empty">
          {unavailable
            ? 'Live run activity unavailable.'
            : 'No agent runs queued or running.'}
        </p>
      ) : (
        <DataTable stack className="ops-dispatch-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Work item</th>
              <th>Phase</th>
              {showRunner && <th>Runner</th>}
              <th className="data-table__num">Elapsed</th>
              <th>Budget</th>
            </tr>
          </thead>
          {groupLiveRunsByIssue(liveRuns).map((group) => {
            const rows = group.runs.map((run) => (
              <DispatchRow
                key={run.id}
                run={run}
                item={itemsByRunId[run.id]}
                session={sessionsByRunId[run.id]}
                selectHref={selectHrefFor?.(run)}
                previewHref={previewHrefFor?.(run)}
                showRunner={showRunner}
              />
            ));
            if (group.runs.length === 1) {
              return <tbody key={group.key}>{rows}</tbody>;
            }
            const item = itemsByRunId[group.runs[0].id];
            const duplicate = duplicatePipelineSummary(group.runs);
            const repo = group.runs[0].repo;
            return (
              <tbody
                key={group.key}
                className="ops-run-group"
                data-duplicate={duplicate ? '' : undefined}
                data-testid={`live-run-group-${group.issueNumber}`}
              >
                <tr className="ops-group-head">
                  <td colSpan={columns}>
                    {item
                      ? `#${item.number} ${item.title}`
                      : `#${group.issueNumber}`}{' '}
                    · {group.runs.length} runs
                    {group.issueNumber !== undefined && (
                      <>
                        {' · '}
                        <Anchor
                          href={itemHref({
                            repo: repoKey(repo),
                            issue: group.issueNumber,
                          })}
                          size="xs"
                          data-testid={`live-run-group-${group.issueNumber}-history`}
                        >
                          attempt history
                        </Anchor>
                      </>
                    )}
                    {duplicate && (
                      <div
                        className="ops-group-alert"
                        role="alert"
                        data-testid={`live-run-group-${group.issueNumber}-duplicate`}
                      >
                        Duplicate attempts: {duplicate} queued/running for this
                        task at once.
                      </div>
                    )}
                  </td>
                </tr>
                {rows}
              </tbody>
            );
          })}
        </DataTable>
      )}
      {footer}
    </OpsPanel>
  );
}

// ---- Recent completions ----

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function RecentCompletionsPanel({
  runs,
  sessionsByRunId = {},
  selectHrefFor,
  previewHrefFor,
  testId = 'latest-outcomes',
  title = 'Recent completions',
  footer,
  mobileInitialCount,
  merged,
  unavailable = false,
}: {
  runs: AgentRun[];
  /** The run read failed: the head shows the unavailable mark, not zero. */
  unavailable?: boolean;
  sessionsByRunId?: Record<string, IssueAgentSessionDoc>;
  selectHrefFor?: (run: AgentRun) => string;
  /** Where a run without an item page previews (`FinishedRunRow`). */
  previewHrefFor?: (run: AgentRun) => string;
  testId?: string;
  title?: string;
  footer?: ReactNode;
  /** Phones show this many rows first, the rest behind a disclosure. */
  mobileInitialCount?: number;
  /** The mockup's head count, "N merged · 24h", which the Bridge streams in
   * from GitHub. Absent, the head counts the listed runs instead. */
  merged?: ReactNode;
}) {
  const classified = runs.map((run) =>
    classifyAgentRun(run, sessionsByRunId[run.id]),
  );
  const succeeded = classified.filter(
    (classification) => classification.status === 'succeeded',
  ).length;
  const failed = classified.filter(
    (classification) => classification.status === 'failed',
  ).length;
  const cycle = median(runs.map((run) => run.elapsedSeconds));
  const table = (
    <DataTable stack>
      <thead>
        <tr>
          <th>Outcome</th>
          <th>Item</th>
          <th>Agent</th>
          <th className="data-table__num">Cycle</th>
          <th className="data-table__num">Cost</th>
          <th className="data-table__num">At</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run, index) => (
          <FinishedRunRow
            key={run.id}
            run={run}
            session={sessionsByRunId[run.id]}
            selectHref={selectHrefFor?.(run)}
            previewHref={previewHrefFor?.(run)}
            mobileExtra={
              mobileInitialCount !== undefined && index >= mobileInitialCount
            }
          />
        ))}
      </tbody>
    </DataTable>
  );

  return (
    <OpsPanel
      title={title}
      count={
        merged ??
        (unavailable
          ? UNAVAILABLE
          : `${succeeded} succeeded · last ${runs.length}`)
      }
      meta={
        [
          merged === undefined
            ? undefined
            : unavailable
              ? 'finished runs unavailable'
              : `${succeeded} succeeded · last ${runs.length}`,
          cycle === undefined
            ? undefined
            : `median cycle ${formatDuration(cycle)} · ${failed} failed`,
        ]
          .filter(Boolean)
          .join(' · ') || undefined
      }
      data-testid={testId}
    >
      {runs.length === 0 ? (
        <p className="ops-empty">
          {unavailable
            ? 'Finished runs unavailable.'
            : 'No finished agent runs yet.'}
        </p>
      ) : mobileInitialCount !== undefined ? (
        <MobileHistoryDisclosure
          hiddenCount={Math.max(0, runs.length - mobileInitialCount)}
          itemLabel="outcome"
          testId="recent-outcomes-disclosure"
        >
          {table}
        </MobileHistoryDisclosure>
      ) : (
        table
      )}
      {footer}
    </OpsPanel>
  );
}

// ---- Decision inbox ----

export interface DecisionRow {
  key: string;
  reason: string;
  title: string;
  ref: string;
  refHref: string;
  agent?: string;
  waitingSince: string;
  respondHref: string;
}

/**
 * The Bridge's decision panel: every waiting decision counts toward the
 * header's `N over SLA · oldest X`, and the first `limit` rows are listed.
 * When more are waiting, a link opens the Inbox, which lists every one.
 */
export function DecisionInboxPanel({
  rows: allRows,
  limit = 5,
  respondLabel = 'Open',
  testId = 'decision-inbox-panel',
  inboxHref = '/inbox',
}: {
  rows: DecisionRow[];
  limit?: number;
  respondLabel?: string;
  testId?: string;
  /** Where every waiting decision is listed. */
  inboxHref?: string;
}) {
  const rows = allRows.slice(0, limit);
  return (
    <OpsPanel
      title="Decision inbox"
      count={allRows.length}
      meta={
        <DecisionSlaMeta
          waitingSince={allRows.map((row) => row.waitingSince)}
        />
      }
      signalled
      data-testid={testId}
    >
      {rows.length === 0 ? (
        <p className="ops-empty">No decisions waiting.</p>
      ) : (
        <ul className="ops-inbox">
          {rows.map((row) => (
            <li key={row.key} data-testid="decision-row">
              <div className="ops-inbox__text">
                <div className="ops-inbox__kind">{row.reason}</div>
                <div className="ops-inbox__title">{row.title}</div>
                <div className="ops-inbox__meta">
                  <Anchor href={row.refHref} className="ops-ref">
                    {row.ref}
                  </Anchor>
                  {row.agent && <span>{row.agent}</span>}
                  <DecisionWaiting since={row.waitingSince} />
                </div>
              </div>
              <Anchor
                href={row.respondHref}
                className="ops-row-action"
                aria-label={`${respondLabel}: ${row.title}`}
              >
                {respondLabel}
              </Anchor>
            </li>
          ))}
        </ul>
      )}
      {allRows.length > rows.length && (
        <Anchor
          href={inboxHref}
          size="sm"
          className="operations-more-link"
          data-testid="decision-inbox-more"
        >
          Showing {rows.length} of {allRows.length} · view all in Inbox →
        </Anchor>
      )}
    </OpsPanel>
  );
}

// ---- CLI sessions ----

/**
 * Host-scoped sessions the repository filter excludes because they name no
 * repository. A host session is not missing and not inactive: nothing on the
 * host vouches for a repository, so a repository-scoped view cannot claim it.
 * Saying so keeps the panel's count honest instead of letting those sessions
 * vanish — see `filterSessionsForRepo`.
 */
function HiddenHostSessionsNote({
  count,
  allSessionsHref,
}: {
  count: number;
  allSessionsHref?: string;
}) {
  const label = `${count} host ${count === 1 ? 'session' : 'sessions'} naming no repository ${
    count === 1 ? 'is' : 'are'
  } hidden by the repository filter.`;
  return (
    <p className="ops-dim" data-testid="cli-sessions-hidden">
      {allSessionsHref ? (
        <Anchor size="xs" className="ops-subtle-link" href={allSessionsHref}>
          {label}
        </Anchor>
      ) : (
        label
      )}
    </p>
  );
}

/** Interactive sessions in flight, in the same panel language. */
export function CliSessionsPanel({
  sessions,
  footer,
  selectHrefFor,
  hiddenHostSessions,
  allSessionsHref,
  unavailable = false,
}: {
  sessions: CliSession[];
  /** The session read failed or was partial: the count is not known. */
  unavailable?: boolean;
  footer?: ReactNode;
  selectHrefFor?: (session: CliSession) => string;
  /** Active host-scoped sessions this view's repository filter left out. */
  hiddenHostSessions?: number;
  /** Where the hidden host sessions can still be listed, unfiltered. */
  allSessionsHref?: string;
}) {
  const hidden =
    hiddenHostSessions !== undefined && hiddenHostSessions > 0
      ? hiddenHostSessions
      : 0;
  return (
    <OpsPanel
      title="CLI sessions"
      count={unavailable ? UNAVAILABLE : sessions.length}
      className="operations-panel"
      data-testid="cli-sessions-panel"
    >
      {sessions.length === 0 ? (
        <p className="ops-empty">
          {unavailable
            ? 'CLI session telemetry unavailable.'
            : hidden > 0
              ? 'No interactive sessions are attributed to this repository.'
              : 'No interactive sessions live or idle.'}
        </p>
      ) : (
        <div className="ops-rows">
          {sessions.map((session) => (
            <SessionRow
              key={session.sessionId}
              form="card"
              cliSession={session}
              selectHref={selectHrefFor?.(session)}
            />
          ))}
        </div>
      )}
      {hidden > 0 ? (
        <HiddenHostSessionsNote
          count={hidden}
          allSessionsHref={allSessionsHref}
        />
      ) : null}
      {footer}
    </OpsPanel>
  );
}
