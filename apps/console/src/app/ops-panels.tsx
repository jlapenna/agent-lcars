import {
  EXECUTION_PHASE_LABELS,
  type ExecutionPhase,
  executionPhase,
} from '@agent-lcars/dispatch-contracts';
import type {
  IssueAgentSessionDoc,
  RunStatusClassification,
} from '@agent-lcars/telemetry';
import { Anchor } from '@mantine/core';
import type { CSSProperties, ReactNode } from 'react';

import {
  type AgentRun,
  groupLiveRunsByIssue,
  MAX_TURNS_BUDGET,
  type QueueRunSummary,
  RUN_TIMEOUT_MINUTES,
} from '../lib/agent-activity';
import type { CliSession } from '../lib/cli-sessions';
import { itemHref } from '../lib/item-href';
import { deriveActivityMetrics, deriveLogicalWork } from '../lib/logical-work';
import { classifyAgentRun } from '../lib/run-classification';
import { docCost } from '../lib/session-ledger';
import { repoKey } from '../lib/watched-repo';
import {
  budgetColor,
  CliSessionRow,
  duplicatePipelineSummary,
  internalRunHref,
  PipelineBadge,
  QueueHealthAlert,
  RowTitle,
  runItemHref,
  type RunItemRef,
  ScreenshotStableDuration,
  STATUS_LABELS,
  titleHrefForRun,
} from './agent-activity-panel';
import { BridgePaneLink } from './bridge-pane-link';
import type { DispatchFigures } from './bridge-readouts';
import { ExecutionStatus } from './execution-status';
import { formatCost, formatDuration } from './format';
import { MobileHistoryDisclosure } from './mobile-history-disclosure';
import {
  formatTokens,
  Meter,
  OpsPanel,
  Sparkline,
  StateMark,
  UNAVAILABLE,
} from './ops-primitives';
import { RelativeTime } from './relative-time';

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

function sessionTokens(session: IssueAgentSessionDoc): number {
  const t = session.tokens;
  return (
    t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens
  );
}

function meterTone(fraction: number): 'warn' | 'fail' | undefined {
  const color = budgetColor(fraction);
  return color === 'red' ? 'fail' : color === 'yellow' ? 'warn' : undefined;
}

// ---- Active dispatches ----

/** The run lifecycle the console actually observes, in order. These are the
 * five blocks of the phase readout. */
const PHASES: readonly ExecutionPhase[] = [
  'queued',
  'claimed',
  'waiting-for-placement',
  'bootstrapping',
  'provider-execution',
];

function runPhase(run: AgentRun): ExecutionPhase | undefined {
  return executionPhase({
    state: run.status === 'queued' ? 'pending' : run.status,
    queue: run.queue,
  });
}

function PhaseBlocks({ run }: { run: AgentRun }) {
  const phase = runPhase(run);
  const index = phase ? PHASES.indexOf(phase) : -1;
  // The running block fills with the wall-clock budget it has used.
  const progress =
    phase === 'provider-execution'
      ? Math.min(1, run.elapsedSeconds / (RUN_TIMEOUT_MINUTES * 60))
      : 0.5;
  const phaseStyle: CSSProperties & { '--p': string } = {
    '--p': `${Math.round(progress * 100)}%`,
  };
  return (
    <div
      className="ops-phase"
      aria-label={
        phase
          ? `Phase ${index + 1} of ${PHASES.length}: ${EXECUTION_PHASE_LABELS[phase]}`
          : 'Phase unavailable'
      }
    >
      {PHASES.map((step, i) => (
        <i
          key={step}
          data-state={i < index ? 'done' : i === index ? 'current' : undefined}
          style={i === index ? phaseStyle : undefined}
        />
      ))}
    </div>
  );
}

/** The run's own execution log: a GitHub Actions run or the executor's. */
function RunLogLink({ run }: { run: AgentRun }) {
  return (
    <Anchor
      href={run.url}
      target="_blank"
      rel="noreferrer"
      size="xs"
      className="ops-subtle-link"
      data-testid="run-log-link"
    >
      {run.url.startsWith('https://github.com/')
        ? 'View run on GitHub ↗'
        : 'View run'}
    </Anchor>
  );
}

/** The ref line carries `repo#N`; the title need not repeat it. */
function bareTitle(title: string): string {
  return title.replace(/^#\d+:?\s*/, '');
}

function runRef(run: AgentRun, item?: RunItemRef): string {
  const number = item?.number ?? run.issueNumber;
  if (number !== undefined) return `${run.repo.name}#${number}`;
  return run.workId ? `work ${run.workId.slice(-6)}` : run.repo.name;
}

function DispatchRow({
  run,
  item,
  session,
  selectHref,
  showRunner,
}: {
  run: AgentRun;
  item?: RunItemRef;
  session?: IssueAgentSessionDoc;
  selectHref?: string;
  showRunner: boolean;
}) {
  const fraction = run.elapsedSeconds / (RUN_TIMEOUT_MINUTES * 60);
  const runHref = runItemHref(run, item);
  const actionHref = runHref ?? internalRunHref(run);
  const title = bareTitle(item ? item.title : run.displayTitle);
  const cost = session ? docCost(session).costUsd : undefined;
  return (
    <tr data-testid="current-run-row" data-status={run.status}>
      <td>
        <PipelineBadge pipeline={run.pipeline} />
      </td>
      <td className="ops-cell-clip ops-dispatch-item">
        {selectHref ? (
          <RowTitle
            text={title}
            mobileHref={titleHrefForRun(run, item)}
            selectHref={selectHref}
          />
        ) : (
          <Anchor
            href={titleHrefForRun(run, item)}
            className="ops-item-title"
            data-testid="live-run-issue-link"
          >
            {title}
          </Anchor>
        )}
        <div className="ops-dispatch-links">
          <BridgePaneLink
            mobileHref={actionHref}
            paneHref={selectHref ?? actionHref}
            className="ops-ref"
            data-testid="current-run-primary-action"
          >
            {runRef(run, item)}
          </BridgePaneLink>
          {runHref && (
            <Anchor
              size="xs"
              className="ops-subtle-link"
              href={`${runHref}#run-${encodeURIComponent(run.id)}`}
            >
              Task/run
            </Anchor>
          )}
          <RunLogLink run={run} />
        </div>
      </td>
      <td>
        <PhaseBlocks run={run} />
        <div className="ops-phase-label">
          <ExecutionStatus
            run={{
              state: run.status === 'queued' ? 'pending' : run.status,
              queue: run.queue,
            }}
          />
        </div>
      </td>
      {showRunner && (
        <td className="ops-dispatch-runner ops-mono-dim ops-wrap">
          {run.queue?.claimedBy ?? UNAVAILABLE}
        </td>
      )}
      <td className="ops-num">
        <ScreenshotStableDuration seconds={run.elapsedSeconds} />
      </td>
      <td className="ops-budget-cell">
        {run.status === 'running' ? (
          <Meter
            fraction={fraction}
            tone={meterTone(fraction)}
            label="Run wall-clock budget"
          />
        ) : (
          <Meter fraction={0} label="Run wall-clock budget" />
        )}
        <div className="ops-budget" data-tone={meterTone(fraction)}>
          <b>{formatDuration(run.elapsedSeconds)}</b> / {RUN_TIMEOUT_MINUTES}m
          {session ? (
            <>
              {' · '}
              <span data-testid="live-run-cost">
                {cost === undefined ? UNAVAILABLE : formatCost(cost)}
              </span>
              {' · '}
              {formatTokens(sessionTokens(session))} tok
              {run.pipeline === 'claude' && (
                <span data-testid="live-run-turns">
                  {' · '}
                  {session.turns} of {MAX_TURNS_BUDGET} turns
                </span>
              )}
              {' · '}
              <Anchor
                href={`/sessions/${session.sessionId}`}
                size="xs"
                data-testid="live-run-session-link"
              >
                session
              </Anchor>
            </>
          ) : (
            ' · session unavailable'
          )}
        </div>
      </td>
    </tr>
  );
}

/** How many logical tasks the shown live runs work, beside the fleet-wide
 * queue by lifecycle stage: a duplicate attempt is a second run, never a
 * second task (#306). The task count follows the panel's own filters
 * (repository, agent, find). The queue is unknown, not empty, when its read
 * failed. The shown runs' queued and running counts are the figures below
 * (`DispatchTelemetry`). */
function LifecycleLine({
  liveRuns,
  queue,
  unavailable,
}: {
  liveRuns: AgentRun[];
  queue?: QueueRunSummary;
  /** The live-run read failed: the task count is unknown, not zero. */
  unavailable: boolean;
}) {
  const { work } = deriveLogicalWork({ runs: liveRuns, taskMeta: new Map() });
  const { logicalTaskCount } = deriveActivityMetrics(work, liveRuns);
  return (
    <p className="ops-dim" data-testid="dispatch-lifecycle">
      <span data-testid="metric-logical-tasks">
        {unavailable
          ? `${UNAVAILABLE} tasks`
          : `${logicalTaskCount} task${logicalTaskCount === 1 ? '' : 's'}`}{' '}
        in flight
      </span>
      {' · fleet '}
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
          <span data-testid="metric-queued-attempts">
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
              <span data-testid="metric-running-attempts">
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
        <table className="ops-table ops-dispatch-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Work item</th>
              <th>Phase</th>
              {showRunner && <th>Runner</th>}
              <th className="ops-num">Elapsed</th>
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
        </table>
      )}
      {footer}
    </OpsPanel>
  );
}

// ---- Recent completions ----

const OUTCOME_TONE: Record<
  RunStatusClassification,
  'ok' | 'fail' | 'warn' | 'neutral'
> = {
  succeeded: 'ok',
  failed: 'fail',
  timeout: 'warn',
  'silent-error': 'warn',
  cancelled: 'neutral',
  running: 'neutral',
};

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
  testId?: string;
  title?: string;
  footer?: ReactNode;
  /** Phones show this many rows first, the rest behind a disclosure. */
  mobileInitialCount?: number;
  /** The mockup's head count, "N merged · 24h", which the Bridge streams in
   * from GitHub. Absent, the head counts the listed runs instead. */
  merged?: ReactNode;
}) {
  const classified = runs.map((run) => ({
    run,
    session: sessionsByRunId[run.id],
    classification: classifyAgentRun(run, sessionsByRunId[run.id]),
  }));
  const succeeded = classified.filter(
    ({ classification }) => classification.status === 'succeeded',
  ).length;
  const failed = classified.filter(
    ({ classification }) => classification.status === 'failed',
  ).length;
  const cycle = median(runs.map((run) => run.elapsedSeconds));
  const table = (
    <table className="ops-table">
      <thead>
        <tr>
          <th>Outcome</th>
          <th>Item</th>
          <th>Agent</th>
          <th className="ops-num">Cycle</th>
          <th className="ops-num">Cost</th>
          <th className="ops-num">At</th>
        </tr>
      </thead>
      <tbody>
        {classified.map(({ run, session, classification }, index) => {
          const selectHref = selectHrefFor?.(run);
          const itemPageHref = runItemHref(run);
          const actionHref = itemPageHref ?? internalRunHref(run);
          const cost = session ? docCost(session).costUsd : undefined;
          return (
            <tr
              key={run.id}
              data-testid="finished-run-row"
              data-status={classification.status}
              data-mobile-history-extra={
                mobileInitialCount !== undefined && index >= mobileInitialCount
                  ? 'true'
                  : undefined
              }
            >
              <td>
                <StateMark
                  tone={OUTCOME_TONE[classification.status]}
                  data-testid="recent-run-conclusion"
                >
                  {STATUS_LABELS[classification.status]}
                </StateMark>
              </td>
              <td className="ops-cell-clip ops-cell-wide">
                <BridgePaneLink
                  mobileHref={actionHref}
                  paneHref={selectHref ?? actionHref}
                  className="ops-ref"
                  data-testid="outcome-primary-action"
                >
                  {runRef(run)}
                </BridgePaneLink>
                {selectHref ? (
                  <RowTitle
                    text={bareTitle(run.displayTitle)}
                    mobileHref={titleHrefForRun(run)}
                    selectHref={selectHref}
                  />
                ) : (
                  <Anchor
                    href={titleHrefForRun(run)}
                    className="ops-item-title"
                    data-testid="recent-run-issue-link"
                  >
                    {bareTitle(run.displayTitle)}
                  </Anchor>
                )}
                {classification.diagnosis && (
                  <span
                    className="ops-diagnosis"
                    data-testid="finished-run-diagnosis"
                  >
                    {classification.diagnosis}
                  </span>
                )}
                {session && (
                  <Anchor
                    href={`/sessions/${session.sessionId}`}
                    size="xs"
                    className="ops-subtle-link"
                    data-testid="finished-run-session-link"
                  >
                    session
                  </Anchor>
                )}
                {/* Where the row selects (a session or a preview), its item
                    page stays one click away, as the old reference link
                    opened it. */}
                {selectHref && itemPageHref && (
                  <Anchor
                    href={itemPageHref}
                    size="xs"
                    className="ops-subtle-link"
                    data-testid="finished-run-item-link"
                  >
                    item
                  </Anchor>
                )}
                <RunLogLink run={run} />
              </td>
              <td>
                <PipelineBadge pipeline={run.pipeline} />
              </td>
              <td className="ops-num">
                <ScreenshotStableDuration seconds={run.elapsedSeconds} />
              </td>
              <td className="ops-num">
                {cost === undefined ? UNAVAILABLE : formatCost(cost)}
              </td>
              <td className="ops-num ops-dim">
                <RelativeTime iso={run.updatedAt} variant="compact" />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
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
            <CliSessionRow
              key={session.sessionId}
              session={session}
              variant="operations"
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
