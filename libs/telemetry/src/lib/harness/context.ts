import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

import { type HarnessGap } from './harness-gap';

export interface HarnessContext {
  /**
   * How LCARS adds context to a running turn after a tool call:
   * - `notice-handler`: a second, synchronous `PostToolUse` hook entry runs
   *   `lcars hook notice` and the harness reads its stdout.
   * - `telemetry-handler`: the telemetry hook itself prints the context.
   * - `plugin`: the plugin runs `lcars hook notice` and injects the result.
   */
  readonly afterTool:
    'notice-handler' | 'telemetry-handler' | 'plugin' | HarnessGap;
}

export const HARNESS_CONTEXT: Readonly<Record<AgentPipeline, HarnessContext>> =
  {
    claude: { afterTool: 'notice-handler' },
    codex: { afterTool: 'notice-handler' },
    opencode: { afterTool: 'plugin' },
    agy: { afterTool: 'telemetry-handler' },
    pi: {
      afterTool: {
        gap: 'The LCARS Pi extension (version 1) only reports telemetry. Pi 1.11.0 offers pi.sendMessage and tool_result handlers that it does not use yet.',
      },
    },
  };
