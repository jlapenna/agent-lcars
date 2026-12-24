import type { WorkflowPlan, WorkflowResult } from '@agent-lcars/work';

export const nodeHeight = 78;
const gap = 48;

const column = 208;

// Plan validation guarantees a DAG. Longest paths put every prerequisite
// above its consumers even when the plan lists consumers first.
export function graphLayout(steps: WorkflowPlan['steps'], height = nodeHeight) {
  const pitch = height + gap;
  const byKey = new Map(steps.map((step) => [step.key, step]));
  const ranks = new Map<string, number>();
  function rank(key: string): number {
    const cached = ranks.get(key);
    if (cached !== undefined) return cached;
    const step = byKey.get(key);
    if (!step) throw new Error('Missing prerequisite ' + key);
    const depth = step.needs.length ? 1 + Math.max(...step.needs.map(rank)) : 0;
    ranks.set(key, depth);
    return depth;
  }
  const rows: WorkflowPlan['steps'][] = [];
  for (const step of steps) {
    const row = (rows[rank(step.key)] ??= []);
    row.push(step);
  }
  const widest = Math.max(...rows.map((row) => row.length));
  // Keep a separate bypass lane per source for edges spanning other ranks.
  const bypasses = new Set<string>();
  for (const step of steps)
    for (const key of step.needs) {
      if (rank(step.key) - rank(key) > 1) bypasses.add(key);
    }
  const lane = new Map([...bypasses].map((key, i) => [key, 10 + i * 9]));
  const margin = lane.size ? 20 + lane.size * 9 : 0;
  const width = margin + column * widest;
  const nodes = rows.flatMap((row, i) =>
    row.map((step, j) => ({
      step,
      x: margin + column * ((widest - row.length) / 2 + j + 0.5),
      y: i * pitch + 4,
    })),
  );
  const positions = new Map(nodes.map((node) => [node.step.key, node]));
  const edges = nodes.flatMap((to) =>
    to.step.needs.map((key) => {
      const from = positions.get(key);
      if (!from) throw new Error('Missing graph node ' + key);
      const y = from.y + height;
      const mid = y + gap / 2;
      const side = lane.get(key);
      const d =
        side !== undefined && to.y - y > gap
          ? `M${from.x} ${y} V${y + 14} H${side} V${to.y - 16} H${to.x} V${to.y}`
          : `M${from.x} ${y} C${from.x} ${mid} ${to.x} ${mid} ${to.x} ${to.y}`;
      return { from: key, to: to.step.key, d };
    }),
  );
  return {
    nodes,
    edges,
    width,
    height: rows.length * pitch - gap + 8,
    minWidth: widest * 134 + margin,
    nodeWidth: column - 18,
  };
}

export function preferredStep(results?: WorkflowResult[]) {
  return (
    results?.find((r) => ['blocked', 'failed', 'parked'].includes(r.state)) ??
    results?.find((r) => r.state === 'waiting')
  )?.key;
}
