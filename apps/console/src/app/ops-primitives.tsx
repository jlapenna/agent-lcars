import type { RunState } from '@agent-lcars/orchestrator';
import type {
  RunStatusClassification,
  SessionLiveness,
  SessionPlanProofStatus,
  SessionPlanStepStatus,
} from '@agent-lcars/telemetry';
import type { ItemState } from '@agent-lcars/work/derive';
import type { ReactNode } from 'react';

import type { FleetRunnerState } from '../lib/autoscaler-status';
import type { ClaimedIdleReasonKind } from '../lib/claimed-idle';
import type { LogicalWorkState } from '../lib/logical-work';
import type { AgentState } from './agents/agent-state';

/** Building blocks of the operations panels (design/fleet-console.html).
 * Dependency-free so client islands such as Shuttlebay can use them. */

export const UNAVAILABLE = '—';

/** Compact token count: 980, 12.2k, 1.42M. */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

/** The one panel (docs/console-information-architecture.md "One scaffold"):
 * the spine, then an optional head - title, count, trailing meta and
 * trailing actions. Without a title it is a spine around its body. */
export function OpsPanel({
  title,
  count,
  meta,
  actions,
  signalled = false,
  className,
  children,
  ...rest
}: {
  title?: string;
  count?: ReactNode;
  meta?: ReactNode;
  /** Head controls after the meta (the Sessions archive's view toggle). */
  actions?: ReactNode;
  /** The decision inbox carries the signal bar down its trailing edge. */
  signalled?: boolean;
  className?: string;
  children: ReactNode;
  'data-testid'?: string;
  'aria-label'?: string;
}) {
  return (
    <section
      className={['ops-panel', className].filter(Boolean).join(' ')}
      data-signalled={signalled ? '' : undefined}
      {...rest}
    >
      <div className="ops-panel__body">
        {title !== undefined && (
          <div className="ops-panel__head">
            <h2 className="ops-panel__title">{title}</h2>
            {count !== undefined && (
              <span className="ops-panel__count">{count}</span>
            )}
            {meta && <span className="ops-panel__meta">{meta}</span>}
            {actions}
          </div>
        )}
        {children}
      </div>
    </section>
  );
}

export type StateTone = 'ok' | 'fail' | 'warn' | 'busy' | 'idle' | 'neutral';

/** The one status mark: a coloured square and its label. Every state the
 * console draws - a run's outcome, a work item's state, a session's
 * liveness, a runner's state - is one of these, never a Badge. */
export function StateMark({
  tone,
  children,
  ...rest
}: {
  tone: StateTone;
  children: ReactNode;
  title?: string;
  /** A client clock may relabel the mark after hydration. */
  suppressHydrationWarning?: boolean;
  'data-testid'?: string;
}) {
  return (
    <span className="ops-state" data-tone={tone} {...rest}>
      {children}
    </span>
  );
}

/** One tone per state, wherever the state is drawn. */
export const RUN_OUTCOME_TONE: Record<RunStatusClassification, StateTone> = {
  succeeded: 'ok',
  failed: 'fail',
  timeout: 'warn',
  'silent-error': 'warn',
  cancelled: 'neutral',
  running: 'neutral',
};

export const ITEM_STATE_TONE: Record<ItemState, StateTone> = {
  running: 'busy',
  parked: 'warn',
  failed: 'fail',
  done: 'ok',
  canceled: 'idle',
};

export const LOGICAL_WORK_TONE: Record<LogicalWorkState, StateTone> = {
  dispatching: 'busy',
  active: 'busy',
  'human-needed': 'warn',
  completed: 'ok',
  anomaly: 'fail',
  unavailable: 'idle',
  unknown: 'idle',
};

/** `blocked` waits on its user inside a turn and `idle` at its prompt; `stale` has no watcher heartbeat, like an
 * offline runner; `ended` also covers a frozen watcher, so it never reads
 * healthy. */
export const SESSION_LIVENESS_TONE: Record<SessionLiveness, StateTone> = {
  live: 'busy',
  blocked: 'warn',
  idle: 'warn',
  ended: 'neutral',
  stale: 'fail',
};

export const PLAN_STEP_TONE: Record<SessionPlanStepStatus, StateTone> = {
  completed: 'ok',
  in_progress: 'busy',
  failed: 'fail',
  skipped: 'idle',
  pending: 'neutral',
};

export const PLAN_PROOF_TONE: Record<SessionPlanProofStatus, StateTone> = {
  passed: 'ok',
  failed: 'fail',
  pending: 'warn',
  skipped: 'idle',
};

/** An orchestrator run (an item's Runs). A finished run whose result is not
 * ok is drawn as `failed`, `fail`, by its row. */
export const RUN_STATE_TONE: Record<RunState, StateTone> = {
  pending: 'neutral',
  running: 'busy',
  finished: 'ok',
  canceled: 'warn',
  lost: 'fail',
};

/** Why claimed work sits idle (Work › claimed-idle). */
export const CLAIMED_IDLE_REASON_TONE: Record<
  ClaimedIdleReasonKind,
  StateTone
> = {
  finished: 'ok',
  observing: 'busy',
  'never-dispatched': 'neutral',
  parked: 'neutral',
  failed: 'neutral',
  lost: 'neutral',
  canceled: 'neutral',
};

export const RUNNER_STATE_TONE: Record<FleetRunnerState, StateTone> = {
  starting: 'neutral',
  idle: 'idle',
  busy: 'busy',
  online: 'ok',
  draining: 'warn',
  offline: 'fail',
};

/** What an agent is doing now (Agents). A cooling provider takes no new work
 * until its cooldown clears. */
export const AGENT_STATE_TONE: Record<AgentState, StateTone> = {
  cooling: 'warn',
  working: 'busy',
  queued: 'neutral',
  idle: 'idle',
};

/** A flat track with a fill: budget, load, share of a total. */
export function Meter({
  fraction,
  tone,
  label,
}: {
  fraction: number;
  tone?: 'warn' | 'fail';
  label: string;
}) {
  const value = Math.max(0, Math.min(1, fraction));
  return (
    <div
      className="ops-meter"
      data-tone={tone}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
    >
      <i style={{ width: `${value * 100}%` }} />
    </div>
  );
}

/** The mockup's bar sparkline: one bar per sample, scaled to the largest,
 * the newest drawn in the accent. A missing sample leaves its slot empty
 * rather than drawing a zero. */
export function Sparkline({
  values,
  label,
}: {
  values: readonly (number | undefined)[];
  label: string;
}) {
  const width = 4;
  const height = 28;
  const max = Math.max(0, ...values.filter((v) => v !== undefined));
  return (
    <svg
      className="ops-spark"
      viewBox={`0 0 ${values.length * width - 1} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      {values.map((value, i) => {
        if (value === undefined) return null;
        const h = Math.max(1.5, max === 0 ? 0 : (value / max) * height);
        return (
          <rect
            key={i}
            data-now={i === values.length - 1 ? '' : undefined}
            x={i * width}
            y={height - h}
            width={width - 1}
            height={h}
          />
        );
      })}
    </svg>
  );
}
