import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

export interface HarnessCli {
  readonly command: string;
  /** Flags that stop permission prompts. Empty when the harness has none. */
  readonly skipPermissions: readonly string[];
  /** Arguments before the session id to reopen a session interactively. */
  readonly resume: readonly string[];
  /** Arguments before the session id to continue a session headlessly. */
  readonly headlessResume: readonly string[];
}

/** Checked against `--help` of Claude Code 2.1.358, Codex 0.180.0,
 * OpenCode 2.6.7, Antigravity 1.6.4 and Pi 1.11.0. */
export const HARNESS_CLI: Readonly<Record<AgentPipeline, HarnessCli>> = {
  claude: {
    command: 'claude',
    skipPermissions: ['--dangerously-skip-permissions'],
    resume: ['--resume'],
    headlessResume: ['--print', '--resume'],
  },
  codex: {
    command: 'codex',
    skipPermissions: ['--dangerously-bypass-approvals-and-sandbox'],
    resume: ['resume'],
    headlessResume: ['exec', 'resume'],
  },
  opencode: {
    command: 'opencode',
    // Approves everything the configuration does not explicitly deny.
    skipPermissions: ['--auto'],
    // Creates the session when the id does not exist.
    resume: ['--session'],
    headlessResume: ['run', '--session'],
  },
  agy: {
    command: 'agy',
    skipPermissions: ['--dangerously-skip-permissions'],
    resume: ['--conversation'],
    // `--print` takes the prompt as its value, so it follows the id.
    headlessResume: ['--conversation'],
  },
  pi: {
    command: 'pi',
    // Pi asks for no approval before tool calls (its docs/security.md).
    // `--approve` trusts project files, which is a different decision.
    skipPermissions: [],
    // Not `--session-id`, which creates a session when the id is missing.
    resume: ['--session'],
    headlessResume: ['--print', '--session'],
  },
};
