import type { QueueAdmissionStatus } from '@agent-lcars/orchestrator';

import type { AgentPipeline, AgentRun } from '../../lib/agent-activity';
import type { CliSession } from '../../lib/cli-sessions';
import { isActiveCliSession } from '../agent-activity-panel';
import { sessionAgentForPipeline } from '../run-view-filters';

/** What an agent is doing now (docs/console-information-architecture.md,
 * "Agents"). A provider cooldown outranks everything: the agent cannot take
 * new work until it clears, whatever it is still finishing. */
export type AgentState = 'cooling' | 'working' | 'queued' | 'idle';

const DAY_MS = 86_400_000;

export interface AgentStateView {
  pipeline: AgentPipeline;
  /** Undefined when neither the live-run read nor the session read said. */
  state?: AgentState;
  /** Dispatched runs claimed and running; undefined when the read failed. */
  running?: number;
  /** Dispatched runs waiting for a runner; undefined when the read failed. */
  queued?: number;
  /** Interactive CLI sessions live or idle; undefined when the read failed. */
  sessions?: number;
  /** The provider's durable admission queue; undefined when unread. */
  provider?: {
    queued: number;
    deferred: number;
    liveClaims: number;
    cooldownUntil?: string;
  };
  /** Runs that finished in the last 24 hours; undefined when the read failed. */
  lastDay?: { finished: number; failed: number };
  /** The most recent finished run. */
  lastRun?: AgentRun;
}

/** One row per dispatch pipeline, from reads the page already holds. */
export function deriveAgentStates({
  pipelines,
  liveRuns,
  recentRuns,
  cliSessions,
  admission,
  now,
}: {
  pipelines: readonly AgentPipeline[];
  /** Undefined when the live-run read failed. */
  liveRuns?: readonly AgentRun[];
  /** Undefined when the finished-run read failed. */
  recentRuns?: readonly AgentRun[];
  /** Undefined when the CLI session read failed. */
  cliSessions?: readonly CliSession[];
  admission?: QueueAdmissionStatus;
  now: number;
}): AgentStateView[] {
  return pipelines.map((pipeline) => {
    const live = liveRuns?.filter((run) => run.pipeline === pipeline);
    const running = live?.filter((run) => run.status === 'running').length;
    const queued = live?.filter((run) => run.status === 'queued').length;
    const agent = sessionAgentForPipeline(pipeline);
    const sessions = cliSessions?.filter(
      (session) => session.agent === agent && isActiveCliSession(session),
    ).length;
    const finished = recentRuns
      ?.filter((run) => run.pipeline === pipeline && run.status === 'completed')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const lastDayRuns = finished?.filter(
      (run) => now - Date.parse(run.updatedAt) <= DAY_MS,
    );
    const admitted = admission?.providers.find(
      (value) => value.pipeline === pipeline,
    );
    const cooldownUntil =
      admitted?.cooldown !== undefined &&
      Date.parse(admitted.cooldown.expiresAt) > now
        ? admitted.cooldown.expiresAt
        : undefined;

    const busy = (running ?? 0) + (sessions ?? 0);
    const known = live !== undefined || sessions !== undefined;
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
      sessions,
      provider: admitted && {
        queued: admitted.queued,
        deferred: admitted.deferred,
        liveClaims: admitted.liveClaims,
        cooldownUntil,
      },
      lastDay: lastDayRuns && {
        finished: lastDayRuns.length,
        failed: lastDayRuns.filter((run) => run.conclusion === 'failure')
          .length,
      },
      lastRun: finished?.[0],
    };
  });
}
