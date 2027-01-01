import { type HarnessGap } from './harness-gap';
import { type HostHarness } from './host-harness';

export interface HarnessContext {
  /**
   * How LCARS adds context to a running turn after a tool call:
   * - `notice-handler`: a second, synchronous `PostToolUse` hook entry runs
   *   `lcars hook notice` and the harness reads its stdout.
   * - `pre-invocation`: the telemetry hook keeps the context and returns it
   *   from the hook that runs before the next model request.
   * - `plugin`: the plugin runs `lcars hook notice` and injects the result.
   */
  readonly afterTool:
    'notice-handler' | 'pre-invocation' | 'plugin' | HarnessGap;
}

export const HARNESS_CONTEXT: Readonly<Record<HostHarness, HarnessContext>> = {
  claude: { afterTool: 'notice-handler' },
  codex: { afterTool: 'notice-handler' },
  opencode: { afterTool: 'plugin' },
  agy: { afterTool: 'pre-invocation' },
  pi: {
    afterTool: {
      gap: 'The LCARS Pi extension (version 1) only reports telemetry. Pi 1.11.0 offers pi.sendMessage and tool_result handlers that it does not use yet.',
    },
  },
  openclaw: {
    afterTool: {
      gap: 'The LCARS OpenClaw plugin (version 1) submits notices as turns only.',
    },
  },
};
