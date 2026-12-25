import { TrajectoryTreeTranscript } from '@assistant-ui/trajectory/react/tree';
import type { TrajectoryNode } from '@assistant-ui/trajectory/tree';
import { Text } from '@mantine/core';
import { useState } from 'react';

type Nodes = TrajectoryNode['children'];

// Only partition the projected tree. Raw events can interleave calls and
// results, and a page boundary may leave a call without its result.
function completedTool(node: Nodes[number]) {
  if (node.type !== 'step' || node.hiddenBy || node.children.length !== 1)
    return;
  const part = node.children[0];
  if (
    part.type !== 'call' ||
    part.status !== 'done' ||
    ['task', 'agents', 'skill'].includes(part.kind)
  )
    return;
  return part.tool;
}

function sections(nodes: Nodes) {
  const parts: {
    children: Nodes;
    tools?: string[];
    reply?: boolean;
    failed?: string;
  }[] = [];
  let start = 0;
  function flush(end: number) {
    if (end > start) parts.push({ children: nodes.slice(start, end) });
    start = end;
  }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const next = nodes[i + 1];
    const tool = completedTool(node);
    const first =
      node.type === 'step' && !node.hiddenBy ? node.children[0] : undefined;
    if (first?.type === 'call' && first.status === 'failed') {
      flush(i);
      // Keep the failed call and any attached subagents in the same tree.
      let end = i + 1;
      while (nodes[end]?.type === 'subagent') end++;
      parts.push({ children: nodes.slice(i, end), failed: first.tool });
      start = end;
      i = end - 1;
    } else if (tool) {
      const tools = [tool];
      let name;
      while (
        i + tools.length < nodes.length &&
        (name = completedTool(nodes[i + tools.length]))
      )
        tools.push(name);
      if (tools.length > 1) {
        flush(i);
        start = i + tools.length;
        parts.push({ children: nodes.slice(i, start), tools });
        i = start - 1;
      }
    } else if (
      node.type === 'step' &&
      node.source === 'agent' &&
      !node.hiddenBy &&
      node.children.some((c) => c.type === 'root' && c.data.part === 'text') &&
      (!next ||
        (next.type === 'step' && next.source === 'user' && !next.hiddenBy))
    ) {
      flush(i);
      parts.push({ children: [node], reply: true });
      start = i + 1;
    }
  }
  flush(nodes.length);
  return parts;
}

function ToolGroup({ tree, tools }: { tree: TrajectoryNode; tools: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="lcars-disclosure lcars-transcript-disclosure"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="lcars-disclosure__summary">
        {tools.length} completed tools · {Array.from(new Set(tools)).join(', ')}
      </summary>
      {open && (
        <TrajectoryTreeTranscript className="lcars-trajectory" tree={tree} />
      )}
    </details>
  );
}

export function TrajectorySections({ tree }: { tree: TrajectoryNode }) {
  const parts = sections(tree.children);
  return (
    <div className="lcars-trajectory-sections">
      {parts.map(({ children, tools, reply, failed }) => {
        const key = children[0].id;
        // Session metadata belongs to the page, never to a tool group.
        const slice = { ...tree, children, totals: undefined };
        if (tools) return <ToolGroup key={key} tools={tools} tree={slice} />;
        return (
          <div
            key={key}
            className={reply ? 'lcars-trajectory-reply' : undefined}
          >
            {failed && (
              <Text size="xs" fw={600} c="red">
                {failed} failed
              </Text>
            )}
            {reply && (
              <Text size="xs" fw={600} c="dimmed">
                Agent reply
              </Text>
            )}
            <TrajectoryTreeTranscript
              className="lcars-trajectory"
              tree={slice}
            />
          </div>
        );
      })}
    </div>
  );
}
