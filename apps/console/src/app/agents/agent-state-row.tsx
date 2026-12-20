import { formatRelativeTime } from '../format';
import { AGENT_STATE_TONE, StateMark, UNAVAILABLE } from '../ops-primitives';
import type { AgentState, AgentStateView } from './agent-state';

const STATE_LABEL: Record<AgentState, string> = {
  cooling: 'cooling down',
  working: 'working',
  queued: 'waiting for a runner',
  idle: 'idle',
};

function counted(value: number | undefined, noun: string): string {
  if (value === undefined) return `${UNAVAILABLE} ${noun}`;
  return `${value} ${noun}`;
}

/** One agent's row in the Agents state table. Each cell names its figure, so
 * the row still reads as a card on a phone, where the head is hidden. */
export function AgentStateRow({ agent }: { agent: AgentStateView }) {
  const { pipeline, state, provider, lastDay } = agent;
  return (
    <tr data-testid={`agent-state-${pipeline}`} data-state={state ?? ''}>
      <td>
        <span className="ops-host">{pipeline}</span>
      </td>
      <td>
        {state === undefined ? (
          <span className="ops-dim">state unavailable</span>
        ) : (
          <StateMark tone={AGENT_STATE_TONE[state]}>
            {STATE_LABEL[state]}
            {state === 'cooling' && provider?.cooldownUntil
              ? ` · clears ${formatRelativeTime(provider.cooldownUntil)}`
              : ''}
          </StateMark>
        )}
      </td>
      <td>
        {counted(agent.running, 'running')} · {counted(agent.queued, 'queued')}{' '}
        ·{' '}
        {counted(agent.sessions, agent.sessions === 1 ? 'session' : 'sessions')}
      </td>
      <td className="ops-dim">
        {provider === undefined
          ? `${UNAVAILABLE} provider queue`
          : `${provider.queued} queued · ${provider.deferred} deferred · ${provider.liveClaims} claimed`}
      </td>
      <td>
        {lastDay === undefined
          ? `${UNAVAILABLE} last 24h`
          : `${lastDay.finished} finished · ${lastDay.failed} failed`}
      </td>
      <td className="ops-dim">
        {lastDay === undefined
          ? `${UNAVAILABLE} last run`
          : lastDay.last === undefined
            ? 'no run in 24h'
            : `last ${lastDay.last.conclusion} ${formatRelativeTime(lastDay.last.updatedAt)}`}
      </td>
    </tr>
  );
}
