import type { TranscriptTimelineEvent } from '@agent-lcars/telemetry';
import type {
  Action,
  Trajectory,
  TrajectoryDocument,
  TrajectoryWithSteps,
} from '@assistant-ui/trajectory';
import { foldKeyOf, stepToTree, toTree } from '@assistant-ui/trajectory/tree';

function toolArguments(input: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(input);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Codex custom tools also accept plain text.
  }
  return { input };
}

/** A missing association (including a page cut) must never attach output to
 * the wrong call. Let the caller display the ordered source events instead. */
export function sessionTrajectory(
  events: TranscriptTimelineEvent[],
): TrajectoryDocument | undefined {
  const trajectories: TrajectoryWithSteps[] = [];
  function append(
    items: TranscriptTimelineEvent[],
    trajectory: Trajectory,
  ): boolean {
    const id = String(trajectories.length);
    const entry: TrajectoryWithSteps = {
      type: 'trajectory',
      trajectory_id: id,
      trajectory,
      steps: [],
    };
    trajectories.push(entry);
    const pending = new Map<string | number, Action>();
    const agents = new Set<Action>();
    for (const [index, e] of items.entries()) {
      if (e.kind === 'result') {
        pending.clear();
        agents.clear();
        continue;
      }
      if (e.kind === 'sidechain-group') {
        const [parent] = agents;
        if (
          agents.size !== 1 ||
          !parent ||
          !append(e.events, {
            parent_trajectory_id: id,
            parent_action_id: parent.action_id,
            parent_reason: 'subagent',
          })
        )
          return false;
        continue;
      }
      if (e.kind === 'tool_result') {
        const key =
          e.callId ||
          (pending.size === 1 ? pending.keys().next().value : undefined);
        if (key === undefined) return false;
        const action = pending.get(key);
        if (!action) return false;
        action.output = [{ type: 'text', text: e.content }];
        action.end_time = e.timestamp;
        action.errored = e.isError;
        pending.delete(key);
        agents.delete(action);
        continue;
      }
      const step_id = entry.steps.length + 1;
      if (e.kind === 'text') {
        entry.steps.push({
          step_id,
          source: e.role === 'user' ? 'user' : 'agent',
          start_time: e.timestamp,
          content: [{ type: 'text', text: e.text }],
        });
        continue;
      }
      // Provider IDs can repeat after a resume or within another agent.
      const action_id = id + '-' + index;
      const action: Action = {
        action_id,
        name: e.name,
        type: 'tool',
        arguments: toolArguments(e.inputJson),
        start_time: e.timestamp,
      };
      const key = e.callId || index;
      if (pending.has(key)) return false;
      pending.set(key, action);
      if (e.name === 'Task' || e.name === 'Agent') agents.add(action);
      entry.steps.push({
        step_id,
        source: 'agent',
        start_time: e.timestamp,
        content: [{ type: 'action', action_id }],
        actions: [action],
      });
    }
    return true;
  }
  return append(events, {})
    ? {
        meta: {
          schema_version: 'trajectory-v1',
          document_type: 'trajectories',
        },
        trajectories,
      }
    : undefined;
}

type CachedStep = { key: string; node: ReturnType<typeof stepToTree> };

/** Per mounted timeline. Later events can change an earlier task's progress,
 * skill instructions, or tool output even when its position hasn't changed. */
export function createTreeBuilder() {
  let prior = new Map<string, CachedStep>();
  return (doc: TrajectoryDocument) => {
    const next = new Map<string, CachedStep>();
    const tree = toTree(doc, {
      step(step, index, entry, context) {
        const id = entry.trajectory_id + '-' + index;
        const key = JSON.stringify([
          step,
          context.hidden.get(step),
          step.actions?.map((a) => foldKeyOf(a, entry, context)),
        ]);
        const cached = prior.get(id);
        const item =
          cached?.key === key
            ? cached
            : { key, node: stepToTree(step, index, entry, context) };
        next.set(id, item);
        return item.node;
      },
    });
    prior = next;
    return tree;
  };
}
