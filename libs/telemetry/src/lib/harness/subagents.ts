import { type HarnessGap } from './harness-gap';
import { type HostHarness } from './host-harness';

export interface HarnessSubagents {
  /**
   * How a finished child becomes its own session document, with usage the
   * child transcript proves it owns.
   */
  readonly collection:
    | {
        readonly event: string;
        readonly transcript: 'claude-sidechain' | 'codex-rollout';
      }
    | HarnessGap;
  /** A child's tool call ships a summary-less event for its parent, so a
   * parent waiting on children stays live. */
  readonly toolCallKeepsParentLive: boolean;
}

export const HARNESS_SUBAGENTS: Readonly<
  Record<HostHarness, HarnessSubagents>
> = {
  claude: {
    collection: { event: 'SubagentStop', transcript: 'claude-sidechain' },
    toolCallKeepsParentLive: true,
  },
  codex: {
    collection: { event: 'SubagentStop', transcript: 'codex-rollout' },
    toolCallKeepsParentLive: false,
  },
  opencode: {
    collection: {
      gap: 'OpenCode names the parent (parentID on session.created), but the LCARS plugin skips child sessions.',
    },
    toolCallKeepsParentLive: false,
  },
  agy: {
    collection: {
      gap: 'Antigravity 1.6.4 has no subagent hook event; its payloads only carry rootConversationId (https://antigravity.google/docs/hooks).',
    },
    toolCallKeepsParentLive: false,
  },
  pi: {
    collection: {
      gap: 'Pi 1.11.0 has no built-in subagents (its README); third-party extensions that add them share no child event.',
    },
    toolCallKeepsParentLive: false,
  },
  openclaw: {
    collection: {
      gap: 'OpenClaw 2026.12.11 reports subagent_spawned and subagent_ended, but the LCARS plugin skips child sessions.',
    },
    toolCallKeepsParentLive: false,
  },
};
