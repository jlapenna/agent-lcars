import { type HarnessGap } from './harness-gap';
import { type HostHarness } from './host-harness';

/**
 * Whether the harness itself reports that a session waits on a person or that
 * its turn failed (docs/hooks-telemetry-design.md §4.8). A gap in `permission`,
 * `question` or `failedStop` is filled from the session's herdr-core terminal,
 * where it runs in one.
 */
export interface HarnessAttention {
  readonly permission: 'event' | HarnessGap;
  readonly question: 'event' | HarnessGap;
  /** An event says the prompt closed, whatever the answer. */
  readonly answered: 'event' | HarnessGap;
  /** `stop-reason`: the ordinary stop event names the failure. */
  readonly failedStop: 'event' | 'stop-reason' | HarnessGap;
}

const AGY_NO_PROMPT_HOOK: HarnessGap = {
  gap: 'Antigravity 1.6.4 fires no hook for its permission and question prompts (https://antigravity.google/docs/hooks).',
};

const OPENCLAW_NO_PROMPT: HarnessGap = {
  gap: 'OpenClaw 2026.12.11 asks for approvals in the conversation itself. Its plugin API reports the decision (onApprovalDecision), not the request.',
};

export const HARNESS_ATTENTION: Readonly<
  Record<HostHarness, HarnessAttention>
> = {
  claude: {
    permission: 'event',
    question: 'event',
    answered: {
      gap: 'Claude Code 2.1.358 fires no hook when a permission prompt is declined; only the approved tool or the next event shows it closed.',
    },
    failedStop: 'event',
  },
  codex: {
    permission: 'event',
    // A question that does not stop Codex is its own tool's PostToolUse.
    question: { gap: 'Codex 0.180.0 has no hook for its question dialog.' },
    answered: {
      gap: 'Codex 0.180.0 has no hook for a closed prompt; only the approved tool or the next event shows it.',
    },
    failedStop: { gap: 'Codex 0.180.0 has no hook for a failed turn.' },
  },
  opencode: {
    permission: 'event',
    question: 'event',
    answered: 'event',
    failedStop: 'event',
  },
  agy: {
    permission: AGY_NO_PROMPT_HOOK,
    question: AGY_NO_PROMPT_HOOK,
    answered: AGY_NO_PROMPT_HOOK,
    failedStop: 'stop-reason',
  },
  pi: {
    permission: 'event',
    question: 'event',
    answered: 'event',
    failedStop: 'event',
  },
  openclaw: {
    permission: OPENCLAW_NO_PROMPT,
    question: OPENCLAW_NO_PROMPT,
    answered: OPENCLAW_NO_PROMPT,
    failedStop: 'event',
  },
};
