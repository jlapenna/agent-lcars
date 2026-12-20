import {
  EXECUTION_PHASE_LABELS,
  type ExecutionPhase,
  executionPhase,
} from '@agent-lcars/dispatch-contracts';
import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';
import { Anchor, Group, Progress, Stack, Text } from '@mantine/core';
import type { CSSProperties } from 'react';

import {
  type AgentRun,
  MAX_TURNS_BUDGET,
  RUN_TIMEOUT_MINUTES,
} from '../lib/agent-activity';
import { classifyAgentRun } from '../lib/run-classification';
import { docCost } from '../lib/session-ledger';
import {
  budgetColor,
  internalRunHref,
  PipelineBadge,
  RepoBadge,
  RowTitle,
  runItemHref,
  type RunItemRef,
  ScreenshotStableDuration,
  STATUS_LABELS,
  titleHrefForRun,
} from './agent-activity-panel';
import { BridgePaneLink } from './bridge-pane-link';
import { ExecutionStatus } from './execution-status';
import { formatCost, formatDuration } from './format';
import {
  formatTokens,
  Meter,
  RUN_OUTCOME_TONE,
  StateMark,
  UNAVAILABLE,
} from './ops-primitives';
import { RelativeTime } from './relative-time';

/**
 * The one row of each kind of run (docs/console-information-architecture.md,
 * "Rows, tables, panels and status marks"): `DispatchRow` for a live run and
 * `FinishedRunRow` for a finished one. Every list and preview of either draws
 * it; `form` picks a `table` row or the selection pane's `preview`.
 */
export type RunRowForm = 'table' | 'preview';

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

/** The run lifecycle the console actually observes, in order. These are the
 * five blocks of the phase readout. */
const PHASES: readonly ExecutionPhase[] = [
  'queued',
  'claimed',
  'waiting-for-placement',
  'bootstrapping',
  'provider-execution',
];

function executionRun(run: AgentRun) {
  return {
    state: run.status === 'queued' ? ('pending' as const) : run.status,
    queue: run.queue,
  };
}

function PhaseBlocks({ run }: { run: AgentRun }) {
  const phase = executionPhase(executionRun(run));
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

function runLogLabel(run: AgentRun): string {
  return run.url.startsWith('https://github.com/')
    ? 'View run on GitHub ↗'
    : 'View run';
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
      {runLogLabel(run)}
    </Anchor>
  );
}

/** The preview's log and session links, on the right of its meta line. */
function PreviewRunLinks({
  run,
  session,
  sessionTestId,
}: {
  run: AgentRun;
  session?: IssueAgentSessionDoc;
  sessionTestId: string;
}) {
  return (
    <Group
      gap={6}
      wrap="nowrap"
      className="agent-run-meta__actions"
      style={{ marginLeft: 'auto', flexShrink: 0 }}
    >
      <Anchor
        href={run.url}
        target="_blank"
        rel="noreferrer"
        size="xs"
        c="dimmed"
      >
        {runLogLabel(run)}
      </Anchor>
      {session && (
        <Anchor
          href={`/sessions/${encodeURIComponent(session.sessionId)}`}
          size="xs"
          c="dimmed"
          data-testid={sessionTestId}
        >
          session
        </Anchor>
      )}
    </Group>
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

/** A row's title. A table row's selects into the Bridge's pane where its
 * list selects; otherwise, and in a preview, it links to the run's page. */
function RunTitle({
  text,
  href,
  form,
  selectHref,
  testId,
}: {
  text: string;
  href: string;
  form: RunRowForm;
  selectHref?: string;
  testId: string;
}) {
  if (form === 'preview') {
    return (
      <Anchor
        href={href}
        size="sm"
        fw={600}
        c="inherit"
        className="operations-item-title"
        style={{ minWidth: 0 }}
        data-testid={testId}
      >
        {text}
      </Anchor>
    );
  }
  if (selectHref) {
    return <RowTitle text={text} mobileHref={href} selectHref={selectHref} />;
  }
  return (
    <Anchor href={href} className="ops-item-title" data-testid={testId}>
      {text}
    </Anchor>
  );
}

/**
 * A live run: a row of Bridge's Active dispatches (`table`, stacked as a
 * card on a phone) or the Bridge's preview of it (`preview`). The table
 * selects into the pane through `selectHref`; the preview has nothing to
 * select and links its title to the run's page.
 */
export function DispatchRow({
  run,
  item,
  session,
  form = 'table',
  selectHref,
  previewHref,
  showRunner = false,
}: {
  run: AgentRun;
  item?: RunItemRef;
  /** Where the run previews when it has no item page; the Bridge or
   * Sessions by default (`internalRunHref`). */
  previewHref?: string;
  /** The joined `issue-agent` session doc for this run (by runId), when the
   * telemetry shipper has one: cost, tokens, turns and the session link. */
  session?: IssueAgentSessionDoc;
  form?: RunRowForm;
  selectHref?: string;
  /** The table's runner column. */
  showRunner?: boolean;
}) {
  const fraction = run.elapsedSeconds / (RUN_TIMEOUT_MINUTES * 60);
  const runHref = runItemHref(run, item);
  const taskRunHref = runHref && `${runHref}#run-${encodeURIComponent(run.id)}`;

  if (form === 'preview') {
    return (
      <Stack gap={4} data-testid="current-run-row" data-status={run.status}>
        <RunTitle
          text={item ? `#${item.number} ${item.title}` : run.displayTitle}
          href={titleHrefForRun(run, item, previewHref)}
          form="preview"
          testId="live-run-issue-link"
        />
        <Group gap="xs" wrap="wrap">
          <ExecutionStatus run={executionRun(run)} />
          <PipelineBadge pipeline={run.pipeline} />
          <RepoBadge repo={run.repo} />
          {taskRunHref && (
            <Anchor size="xs" href={taskRunHref}>
              Task/run
            </Anchor>
          )}
        </Group>
        <Group gap={6} wrap="wrap" className="agent-run-meta">
          <Text size="sm" c="dimmed" style={{ flexShrink: 0 }}>
            {run.status === 'running' ? (
              <>
                <ScreenshotStableDuration seconds={run.elapsedSeconds} /> of{' '}
                {RUN_TIMEOUT_MINUTES}m
              </>
            ) : (
              <>
                queued <ScreenshotStableDuration seconds={run.elapsedSeconds} />
              </>
            )}
          </Text>
          <PreviewRunLinks
            run={run}
            session={session}
            sessionTestId="live-run-session-link"
          />
        </Group>
        {run.status === 'running' && (
          <Progress
            value={Math.min(100, fraction * 100)}
            color={budgetColor(fraction)}
            size="sm"
            aria-label="Run wall-clock budget"
          />
        )}
        {run.status === 'running' &&
          session &&
          // OpenCode has no turn cap, so the turn gauge is Claude-only - see
          // MAX_TURNS_BUDGET's doc comment.
          (run.pipeline === 'claude' || session.totalCostUsd !== undefined) && (
            <Group gap={6} wrap="wrap">
              {run.pipeline === 'claude' && (
                <Text size="xs" c="dimmed" data-testid="live-run-turns">
                  {session.turns} of {MAX_TURNS_BUDGET} turns
                </Text>
              )}
              {session.totalCostUsd !== undefined && (
                <Text size="xs" c="dimmed" data-testid="live-run-cost">
                  {formatCost(session.totalCostUsd)}
                </Text>
              )}
            </Group>
          )}
      </Stack>
    );
  }

  const actionHref = runHref ?? previewHref ?? internalRunHref(run);
  const cost = session ? docCost(session).costUsd : undefined;
  return (
    <tr data-testid="current-run-row" data-status={run.status}>
      <td>
        <PipelineBadge pipeline={run.pipeline} />
      </td>
      <td className="ops-cell-clip ops-dispatch-item">
        <RunTitle
          text={bareTitle(item ? item.title : run.displayTitle)}
          href={titleHrefForRun(run, item, previewHref)}
          selectHref={selectHref}
          form="table"
          testId="live-run-issue-link"
        />
        <div className="ops-dispatch-links">
          <BridgePaneLink
            mobileHref={actionHref}
            paneHref={selectHref ?? actionHref}
            className="ops-ref"
            data-testid="current-run-primary-action"
          >
            {runRef(run, item)}
          </BridgePaneLink>
          {taskRunHref && (
            <Anchor size="xs" className="ops-subtle-link" href={taskRunHref}>
              Task/run
            </Anchor>
          )}
          <RunLogLink run={run} />
        </div>
      </td>
      <td>
        <PhaseBlocks run={run} />
        <div className="ops-phase-label">
          <ExecutionStatus run={executionRun(run)} />
        </div>
      </td>
      {showRunner && (
        <td className="ops-dispatch-runner ops-mono-dim ops-wrap">
          {run.queue?.claimedBy ?? UNAVAILABLE}
        </td>
      )}
      <td className="data-table__num">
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
                href={`/sessions/${encodeURIComponent(session.sessionId)}`}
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

/**
 * A finished run: a row of Sessions' Recent completions (`table`, stacked
 * as a card on a phone) or the Bridge's and Sessions' preview of it
 * (`preview`).
 *
 * Its outcome mark and any diagnosis come from the run-status classifier
 * (classifyAgentRun/@agent-lcars/telemetry), joined to the run's session doc
 * by runId when one exists - a silent-error run (GitHub said success, but
 * the session shows a known failure signature or shipped nothing) gets a
 * distinct mark and a short explanation, not just "success".
 */
export function FinishedRunRow({
  run,
  session,
  form = 'table',
  selectHref,
  previewHref,
  mobileExtra = false,
}: {
  run: AgentRun;
  session?: IssueAgentSessionDoc;
  form?: RunRowForm;
  selectHref?: string;
  /** As `DispatchRow`'s. */
  previewHref?: string;
  /** A table row a phone keeps behind the list's history disclosure. */
  mobileExtra?: boolean;
}) {
  const classification = classifyAgentRun(run, session);
  const outcome = (
    <StateMark
      tone={RUN_OUTCOME_TONE[classification.status]}
      data-testid="recent-run-conclusion"
    >
      {STATUS_LABELS[classification.status]}
    </StateMark>
  );

  if (form === 'preview') {
    return (
      <Stack
        gap={2}
        data-testid="finished-run-row"
        data-status={classification.status}
      >
        <RunTitle
          text={run.displayTitle}
          href={titleHrefForRun(run, undefined, previewHref)}
          form="preview"
          testId="recent-run-issue-link"
        />
        <Group gap="xs" wrap="wrap">
          {outcome}
          <PipelineBadge pipeline={run.pipeline} />
          <RepoBadge repo={run.repo} />
        </Group>
        <Group gap="xs" wrap="wrap" className="agent-run-meta">
          <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
            {formatDuration(run.elapsedSeconds)} · finished{' '}
            <RelativeTime iso={run.updatedAt} />
          </Text>
          <PreviewRunLinks
            run={run}
            session={session}
            sessionTestId="finished-run-session-link"
          />
        </Group>
        {classification.diagnosis && (
          <Text size="xs" c="orange" data-testid="finished-run-diagnosis">
            {classification.diagnosis}
          </Text>
        )}
      </Stack>
    );
  }

  const itemPageHref = runItemHref(run);
  const actionHref = itemPageHref ?? previewHref ?? internalRunHref(run);
  const cost = session ? docCost(session).costUsd : undefined;
  return (
    <tr
      data-testid="finished-run-row"
      data-status={classification.status}
      data-mobile-history-extra={mobileExtra ? 'true' : undefined}
    >
      <td>{outcome}</td>
      <td className="ops-cell-clip ops-cell-wide">
        <BridgePaneLink
          mobileHref={actionHref}
          paneHref={selectHref ?? actionHref}
          className="ops-ref"
          data-testid="outcome-primary-action"
        >
          {runRef(run)}
        </BridgePaneLink>
        <RunTitle
          text={bareTitle(run.displayTitle)}
          href={titleHrefForRun(run, undefined, previewHref)}
          selectHref={selectHref}
          form="table"
          testId="recent-run-issue-link"
        />
        {classification.diagnosis && (
          <span className="ops-diagnosis" data-testid="finished-run-diagnosis">
            {classification.diagnosis}
          </span>
        )}
        {session && (
          <Anchor
            href={`/sessions/${encodeURIComponent(session.sessionId)}`}
            size="xs"
            className="ops-subtle-link"
            data-testid="finished-run-session-link"
          >
            session
          </Anchor>
        )}
        {/* Where the row selects (a session or a preview), its item page
            stays one click away, as the old reference link opened it. */}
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
      <td className="data-table__num">
        <ScreenshotStableDuration seconds={run.elapsedSeconds} />
      </td>
      <td className="data-table__num">
        {cost === undefined ? UNAVAILABLE : formatCost(cost)}
      </td>
      <td className="data-table__num ops-dim">
        <RelativeTime iso={run.updatedAt} variant="compact" />
      </td>
    </tr>
  );
}
