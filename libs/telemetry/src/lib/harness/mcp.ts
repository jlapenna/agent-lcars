import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

import { type HarnessGap } from './harness-gap';

export interface HarnessMcp {
  /** Variable that names the session to the harness's own shell commands. */
  readonly sessionVariable: string;
  /** `_meta` field that names the calling session on every tool call. */
  readonly sessionMetaKey: string | HarnessGap;
  /**
   * One server process can serve sessions in several terminals, so the
   * terminal it was started from proves nothing about the caller.
   */
  readonly sharedServer: boolean;
  /**
   * Where `lcars integration install` registers the server, relative to the
   * directory in `HARNESS_INTEGRATION`. `harness-cli` means the harness's own
   * command makes the change.
   */
  readonly registeredIn: string;
}

/** Observed on real tool calls on 2026-12-25 (docs/mcp-server.md §2). */
export const HARNESS_MCP = {
  claude: {
    sessionVariable: 'CLAUDE_CODE_SESSION_ID',
    sessionMetaKey: {
      gap: 'Claude Code 2.1.358 sends only claudecode/toolUseId in _meta. Its per-process session record names the session instead.',
    },
    sharedServer: false,
    registeredIn: 'harness-cli',
  },
  codex: {
    sessionVariable: 'CODEX_THREAD_ID',
    sessionMetaKey: 'threadId',
    sharedServer: false,
    registeredIn: 'config.toml',
  },
  opencode: {
    sessionVariable: 'OPENCODE_SESSION_ID',
    sessionMetaKey: 'ai.opencode/sessionID',
    sharedServer: true,
    registeredIn: 'opencode/plugins/lcars-mcp.js',
  },
  agy: {
    sessionVariable: 'ANTIGRAVITY_CONVERSATION_ID',
    sessionMetaKey: 'antigravity.google/conversation_id',
    sharedServer: true,
    registeredIn: 'mcp_config.json',
  },
  pi: {
    sessionVariable: 'PI_SESSION_ID',
    sessionMetaKey: {
      gap: 'Pi 1.11.0 sends no session in _meta. The LCARS extension registers the server with the ID in its environment.',
    },
    sharedServer: false,
    registeredIn: 'extensions/lcars-mcp.ts',
  },
} as const satisfies Readonly<Record<AgentPipeline, HarnessMcp>>;
