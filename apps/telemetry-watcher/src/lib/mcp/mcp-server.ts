import { McpServer } from '@modelcontextprotocol/server';

import type { HookRuntime } from '../hook/hook-payload';
import { type CallerDeps, callerEnvironment } from './caller-session';
import {
  type LcarsCommandRunner,
  offeredTools,
  runLcarsCommand,
} from './lcars-tools';

export interface ToolCallResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

const INSTRUCTIONS =
  'Agent LCARS tools for this session: wait on events instead of polling, publish artifacts for the user and read their feedback, and check who owns an issue. The lcars-usage and share-media skills say when to use them.';
/** Names no tool, because a run is offered only some of them. */
const RUN_INSTRUCTIONS =
  'Agent LCARS tools this dispatched run can use. The lcars-session-updates and share-media skills say when to use them.';

function failure(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** One tool call: the caller's session, then the command it stands for. */
export async function callLcarsTool(
  runtime: HookRuntime,
  argv: readonly string[],
  meta: Readonly<Record<string, unknown>> | undefined,
  deps: CallerDeps & { readonly run?: LcarsCommandRunner },
): Promise<ToolCallResult> {
  const caller = callerEnvironment(runtime, meta, deps);
  if (!caller.ok) return failure(caller.error);
  const outcome = await (deps.run ?? runLcarsCommand)(argv, caller.env);
  const text = [outcome.stdout, outcome.stderr].filter(Boolean).join('\n');
  return outcome.exitCode === 0
    ? { content: [{ type: 'text', text: text || 'ok' }] }
    : failure(text || `lcars ${argv[0]} exited ${outcome.exitCode}`);
}

export function buildLcarsMcpServer(
  runtime: HookRuntime,
  deps: CallerDeps,
): McpServer {
  const server = new McpServer(
    { name: 'lcars', title: 'Agent LCARS', version: '1.0.0' },
    {
      instructions: deps.env['LCARS_RUN_ID'] ? RUN_INSTRUCTIONS : INSTRUCTIONS,
    },
  );
  for (const tool of offeredTools(deps.env)) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: tool.readOnly },
      },
      (input, ctx) =>
        callLcarsTool(
          runtime,
          tool.argv(input),
          ctx.mcpReq._meta as Record<string, unknown> | undefined,
          deps,
        ),
    );
  }
  return server;
}
