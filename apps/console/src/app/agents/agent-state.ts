import type { QueueAdmissionStatus } from '@agent-lcars/orchestrator';
import { isActiveLiveness } from '@agent-lcars/telemetry';

import type {
  AgentDaySummary,
  AgentPipeline,
  LivePipelineCount,
} from '../../lib/agent-activity';
import type { CliSession } from '../../lib/cli-sessions';
import { sessionAgentForPipeline } from '../run-view-filters';

/** What an agent is doing now (docs/console-information-architecture.md,
 * "Agents"). A provider cooldown outranks everything: the agent cannot take
 * new work until it clears, whatever it is still finishing. */
export type AgentState = 'cooling' | 'working' | 'queued' | 'idle';

export interface AgentStateView {
  pipeline: AgentPipeline;
  /** Undefined when nothing visible says the agent is busy and either the
   * live-run read or the session read is missing. */
  state?: AgentState;
  /** Dispatched runs claimed and running; undefined when the read failed. */
  running?: number;
  /** Dispatched runs waiting for a runner; undefined when the read failed. */
  queued?: number;
  /** Interactive CLI sessions live or idle; undefined when the read was
   * incomplete, even though the sessions it did return still count towards
   * the state. */
  sessions?: number;
  /** The provider's durable admission queue; undefined when unread. */
  provider?: {
    queued: number;
    deferred: number;
    liveClaims: number;
    cooldownUntil?: string;
  };
  /** Runs that finished in the last 24 hours, and the latest; undefined when
   * the day could not be read in full. */
  lastDay?: AgentDaySummary;
}

/** One row per dispatch pipeline, from reads the page already holds. */
export function deriveAgentStates({
  pipelines,
  live,
  day,
  cliSessions,
  sessionsComplete,
  admission,
  cooldowns,
  now,
}: {
  pipelines: readonly AgentPipeline[];
  /** Live runs per pipeline, counted before task projection; undefined when
   * the live-run read failed. */
  live?: Readonly<Record<string, LivePipelineCount>>;
  /** The last 24 hours per pipeline; undefined when unread or incomplete. */
  day?: ReadonlyMap<string, AgentDaySummary>;
  /** The sessions the CLI session read returned, complete or not. */
  cliSessions: readonly CliSession[];
  /** False when the session read failed or stopped at its limit. */
  sessionsComplete: boolean;
  admission?: QueueAdmissionStatus;
  /** When each pipeline's provider cooldown expires, from the cooldown
   * records alone; for a page that reads them without the admission queue.
   * Admission's cooldown wins when both are given. */
  cooldowns?: Readonly<Record<string, string | undefined>>;
  now: number;
}): AgentStateView[] {
  return pipelines.map((pipeline) => {
    const running = live && (live[pipeline]?.running ?? 0);
    const queued = live && (live[pipeline]?.queued ?? 0);
    const agent = sessionAgentForPipeline(pipeline);
    const knownSessions = cliSessions.filter(
      (session) =>
        session.agent === agent && isActiveLiveness(session.liveness),
    ).length;
    const admitted = admission?.providers.find(
      (value) => value.pipeline === pipeline,
    );
    const cooldownExpiry =
      admitted?.cooldown?.expiresAt ?? cooldowns?.[pipeline];
    const cooldownUntil =
      cooldownExpiry !== undefined && Date.parse(cooldownExpiry) > now
        ? cooldownExpiry
        : undefined;

    const busy = (running ?? 0) + knownSessions;
    // Idle is a claim about both sources: either read missing, an agent with
    // nothing visible may still be busy.
    const known = live !== undefined && sessionsComplete;
    const state: AgentState | undefined = cooldownUntil
      ? 'cooling'
      : busy > 0
        ? 'working'
        : (queued ?? 0) > 0
          ? 'queued'
          : known
            ? 'idle'
            : undefined;

    return {
      pipeline,
      state,
      running,
      queued,
      sessions: sessionsComplete ? knownSessions : undefined,
      provider: admitted && {
        queued: admitted.queued,
        deferred: admitted.deferred,
        liveClaims: admitted.liveClaims,
        cooldownUntil,
      },
      lastDay: day && (day.get(pipeline) ?? { finished: 0, failed: 0 }),
    };
  });
}
