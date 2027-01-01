import { type SessionEventKind } from '../session-event';
import { type HarnessGap } from './harness-gap';
import { type HostHarness } from './host-harness';

export interface HarnessLifecycleEvent {
  /** The harness's own event name. */
  readonly native: string;
  /** `hook_event_name` the `lcars hook` client receives for it. */
  readonly reportedAs: string;
  readonly kind: SessionEventKind;
  /** The event describes a child session, never the parent. */
  readonly subagent?: true;
  /** Settings hooks only: the entry runs in the background. */
  readonly async?: true;
  /** Settings hooks only: the entry's timeout in seconds. */
  readonly timeout?: number;
  /** Settings hooks only: the root-owned `managedSettingsFile` registers the
   * entry, never `lcars integration install`. Codex asks a person to review
   * every new user-level entry, so new Codex events belong here
   * (docs/hooks-telemetry-design.md §4.6). */
  readonly managed?: true;
}

export interface HarnessLifecycle {
  /** Every native event LCARS registers or subscribes to. */
  readonly events: readonly HarnessLifecycleEvent[];
  /**
   * What the harness's end event means: `process-exit` when the session's
   * process or runtime ends, `session-deleted` when only deleting or resetting
   * the session reports one.
   */
  readonly sessionEnd: 'process-exit' | 'session-deleted' | HarnessGap;
}

export const HARNESS_LIFECYCLE: Readonly<
  Record<HostHarness, HarnessLifecycle>
> = {
  claude: {
    events: [
      // SessionStart cannot be async: its stdout is injected as context.
      {
        native: 'SessionStart',
        reportedAs: 'SessionStart',
        kind: 'start',
        timeout: 10,
      },
      {
        native: 'UserPromptSubmit',
        reportedAs: 'UserPromptSubmit',
        kind: 'prompt',
        async: true,
      },
      {
        native: 'PostToolUse',
        reportedAs: 'PostToolUse',
        kind: 'tool',
        async: true,
      },
      // Synchronous: `claude -p` skips SessionEnd hooks when it exits with an
      // async Stop hook still running.
      { native: 'Stop', reportedAs: 'Stop', kind: 'stop', timeout: 5 },
      {
        native: 'SubagentStop',
        reportedAs: 'SubagentStop',
        kind: 'stop',
        subagent: true,
        async: true,
      },
      // Runs instead of Stop when the turn ends in an API error.
      {
        native: 'StopFailure',
        reportedAs: 'StopFailure',
        kind: 'stop-failed',
        timeout: 5,
      },
      {
        native: 'Interrupt',
        reportedAs: 'Interrupt',
        kind: 'stop',
        timeout: 5,
      },
      // Asynchronous and silent, so telemetry never decides a prompt.
      {
        native: 'PermissionRequest',
        reportedAs: 'PermissionRequest',
        kind: 'blocked',
        async: true,
      },
      {
        native: 'Elicitation',
        reportedAs: 'Elicitation',
        kind: 'blocked',
        async: true,
      },
      {
        native: 'ElicitationResult',
        reportedAs: 'ElicitationResult',
        kind: 'heartbeat',
        async: true,
      },
      // The default budget is 1.5 s; a per-hook timeout raises it.
      {
        native: 'SessionEnd',
        reportedAs: 'SessionEnd',
        kind: 'end',
        timeout: 5,
      },
    ],
    sessionEnd: 'process-exit',
  },
  codex: {
    events: [
      {
        native: 'SessionStart',
        reportedAs: 'SessionStart',
        kind: 'start',
        timeout: 10,
      },
      {
        native: 'UserPromptSubmit',
        reportedAs: 'UserPromptSubmit',
        kind: 'prompt',
        async: true,
      },
      {
        native: 'PostToolUse',
        reportedAs: 'PostToolUse',
        kind: 'tool',
        async: true,
      },
      // Synchronous: an async Stop can still hold the session lock when
      // SessionEnd starts.
      { native: 'Stop', reportedAs: 'Stop', kind: 'stop', timeout: 5 },
      {
        native: 'SubagentStop',
        reportedAs: 'SubagentStop',
        kind: 'stop',
        subagent: true,
        async: true,
      },
      {
        native: 'Interrupt',
        reportedAs: 'Interrupt',
        kind: 'stop',
        timeout: 1,
      },
      {
        native: 'PermissionRequest',
        reportedAs: 'PermissionRequest',
        kind: 'blocked',
        async: true,
        managed: true,
      },
      // Codex kills SessionEnd hooks at 3 s whatever their timeout.
      {
        native: 'SessionEnd',
        reportedAs: 'SessionEnd',
        kind: 'end',
        timeout: 3,
      },
    ],
    sessionEnd: 'process-exit',
  },
  opencode: {
    events: [
      { native: 'session.created', reportedAs: 'SessionStart', kind: 'start' },
      {
        native: 'session.execution.started',
        reportedAs: 'SessionStart',
        kind: 'start',
      },
      {
        native: 'session.inbox.delivered',
        reportedAs: 'UserPromptSubmit',
        kind: 'prompt',
      },
      {
        native: 'session.tool.success',
        reportedAs: 'PostToolUse',
        kind: 'tool',
      },
      { native: 'session.idle', reportedAs: 'Stop', kind: 'stop' },
      {
        native: 'session.execution.succeeded',
        reportedAs: 'Stop',
        kind: 'stop',
      },
      {
        native: 'session.execution.failed',
        reportedAs: 'StopFailure',
        kind: 'stop-failed',
      },
      {
        native: 'permission.asked',
        reportedAs: 'PermissionRequest',
        kind: 'blocked',
      },
      {
        native: 'permission.replied',
        reportedAs: 'ElicitationResult',
        kind: 'heartbeat',
      },
      { native: 'form.created', reportedAs: 'Elicitation', kind: 'blocked' },
      {
        native: 'form.replied',
        reportedAs: 'ElicitationResult',
        kind: 'heartbeat',
      },
      {
        native: 'form.cancelled',
        reportedAs: 'ElicitationResult',
        kind: 'heartbeat',
      },
      {
        native: 'session.execution.interrupted',
        reportedAs: 'Stop',
        kind: 'stop',
      },
      { native: 'session.deleted', reportedAs: 'SessionEnd', kind: 'end' },
    ],
    sessionEnd: 'session-deleted',
  },
  agy: {
    events: [
      {
        native: 'SessionStart',
        reportedAs: 'SessionStart',
        kind: 'start',
        timeout: 10,
      },
      {
        native: 'PreInvocation',
        reportedAs: 'PreInvocation',
        kind: 'prompt',
        timeout: 10,
      },
      {
        native: 'PostToolUse',
        reportedAs: 'PostToolUse',
        kind: 'tool',
        timeout: 10,
      },
      { native: 'Stop', reportedAs: 'Stop', kind: 'stop', timeout: 10 },
    ],
    sessionEnd: {
      gap: 'Antigravity 1.6.4 fires SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation and Stop only (https://antigravity.google/docs/hooks).',
    },
  },
  pi: {
    events: [
      { native: 'session_start', reportedAs: 'SessionStart', kind: 'start' },
      { native: 'agent_start', reportedAs: 'UserPromptSubmit', kind: 'prompt' },
      { native: 'tool_execution_end', reportedAs: 'PostToolUse', kind: 'tool' },
      { native: 'agent_settled', reportedAs: 'Stop', kind: 'stop' },
      // agent_before_settle, which names the outcome, picks between these.
      {
        native: 'agent_settled',
        reportedAs: 'StopFailure',
        kind: 'stop-failed',
      },
      {
        native: 'ui_prompt_start',
        reportedAs: 'PermissionRequest',
        kind: 'blocked',
      },
      { native: 'ui_prompt_start', reportedAs: 'Elicitation', kind: 'blocked' },
      {
        native: 'ui_prompt_end',
        reportedAs: 'ElicitationResult',
        kind: 'heartbeat',
      },
      { native: 'session_shutdown', reportedAs: 'SessionEnd', kind: 'end' },
    ],
    sessionEnd: 'process-exit',
  },
  openclaw: {
    events: [
      // The first turn of a conversation.
      {
        native: 'model_call_started',
        reportedAs: 'SessionStart',
        kind: 'start',
      },
      {
        native: 'model_call_started',
        reportedAs: 'UserPromptSubmit',
        kind: 'prompt',
      },
      { native: 'after_tool_call', reportedAs: 'PostToolUse', kind: 'tool' },
      { native: 'agent_end', reportedAs: 'Stop', kind: 'stop' },
      { native: 'agent_end', reportedAs: 'StopFailure', kind: 'stop-failed' },
      { native: 'session_end', reportedAs: 'SessionEnd', kind: 'end' },
    ],
    sessionEnd: 'session-deleted',
  },
};
