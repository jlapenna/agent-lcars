import {
  type AgentPipeline,
  DISPATCH_PIPELINES,
} from '@agent-lcars/dispatch-contracts';
import {
  HARNESS_LIFECYCLE,
  type SessionBlockReason,
  type SessionEventKind,
  type SessionStopFailureReason,
  sessionStopFailureReason,
} from '@agent-lcars/telemetry';

import { blockAsk, OPEN_QUESTION_TOOL, QUESTION_TOOL } from './block-ask';

/** Runtimes whose hooks the `lcars hook <runtime>` client understands. */
export const HOOK_RUNTIMES = DISPATCH_PIPELINES;
export type HookRuntime = AgentPipeline;

export function isHookRuntime(value: unknown): value is HookRuntime {
  return HOOK_RUNTIMES.includes(value as HookRuntime);
}

/**
 * The subset of a runtime hook's stdin JSON the client acts on. Claude Code
 * (https://code.claude.com/docs/en/hooks) and Codex
 * (https://learn.chatgpt.com/docs/hooks) share the field names; both were
 * verified on 2026-10-10 (Claude Code 2.1.296 in print mode, Codex 0.162.1
 * under `codex exec`) to fire `SessionStart`, `UserPromptSubmit`,
 * `PostToolUse`, `Stop`, and `SessionEnd` with `session_id`, `cwd`, and
 * `transcript_path`. `prompt`, `tool_response`, and `last_assistant_message`
 * are deliberately not read, and `tool_input` only when it asks a person
 * something (`blockAsk`): otherwise the client ships summaries, never bodies.
 */
export interface HookPayload {
  readonly hookEventName: string;
  /** Claude and Codex subagent hooks name the parent here, not the child. */
  readonly sessionId: string;
  /** Claude always sets it; Codex documents it as nullable. */
  readonly transcriptPath?: string;
  readonly cwd?: string;
  /** Every directory the event names: `cwd`, and each Antigravity
   * workspace root. `truncated` when it named more than are kept. */
  readonly directories: readonly string[];
  readonly directoriesTruncated?: true;
  /** `SessionStart.source`: startup | resume | clear | compact | fork. */
  readonly source?: string;
  /** `SessionEnd.reason`. */
  readonly reason?: string;
  /** Codex puts the model on every payload; Claude only sometimes. */
  readonly model?: string;
  /** Present inside a subagent. OpenCode and mid-turn Claude subagent hooks
   * remain parent-owned; Claude SubagentStop and Codex require a verified
   * distinct child transcript and owned usage. */
  readonly isSubagent: boolean;
  readonly agentId?: string;
  /** Claude and Codex SubagentStop supply the child path separately from the parent. */
  readonly agentTranscriptPath?: string;
  /** What a blocking event waits on. */
  readonly blockReason?: SessionBlockReason;
  /** What a blocking event asks, bounded. */
  readonly blockAsk?: string;
  /** The event asks a question that does not stop the session. */
  readonly asksOpenQuestion?: true;
  /** `StopFailure.error`, reduced to the known words. */
  readonly stopFailureReason?: SessionStopFailureReason;
  /** `PostToolUse.duration_ms`: the tool's own run, without any prompt. */
  readonly durationMs?: number;
  /** When an in-process plugin saw the event; its client starts later. */
  readonly occurredAt?: string;
}

/** Hook event name → session event kind, for the events the harness
 * capability record lists. Others (Notification, PreCompact, ...) are accepted
 * and ignored; subagent events are resolved per runtime. An answered prompt
 * only proves the session works again, which is what a heartbeat says. */
export const HOOK_EVENT_KINDS: Readonly<
  Partial<Record<string, SessionEventKind>>
> = Object.fromEntries(
  HOOK_RUNTIMES.flatMap((runtime) => HARNESS_LIFECYCLE[runtime].events)
    .filter((event) => !event.subagent)
    .map((event) => [event.reportedAs, event.kind]),
);

function blockReasonOf(
  hookEventName: string,
  toolName: unknown,
): SessionBlockReason | undefined {
  if (hookEventName === 'Elicitation') return 'question';
  if (hookEventName !== 'PermissionRequest') return undefined;
  return toolName === QUESTION_TOOL ? 'question' : 'permission';
}

/** Directories kept from one event; an event naming more is out of scope. */
export const MAX_EVENT_DIRECTORIES = 8;

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function parseHookPayload(
  raw: string,
  fallbackEventName?: string,
): HookPayload | undefined {
  if (raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const hookEventName =
    optionalString(record['hook_event_name']) ??
    optionalString(fallbackEventName);
  const sessionId =
    optionalString(record['session_id']) ??
    optionalString(record['conversationId']);
  if (!hookEventName || !sessionId) return undefined;
  const transcriptPath =
    optionalString(record['transcript_path']) ??
    optionalString(record['transcriptPath']);
  const workspacePaths = Array.isArray(record['workspacePaths'])
    ? record['workspacePaths']
    : undefined;
  const cwd =
    optionalString(record['cwd']) ?? optionalString(workspacePaths?.[0]);
  const named = [
    ...new Set(
      [record['cwd'], ...(workspacePaths ?? [])].filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.length > 0,
      ),
    ),
  ];
  const directories = named.slice(0, MAX_EVENT_DIRECTORIES);
  const source = optionalString(record['source']);
  const reason =
    optionalString(record['reason']) ??
    optionalString(record['terminationReason']);
  const model =
    optionalString(record['model']) ?? optionalString(record['modelName']);
  const agentId = optionalString(record['agent_id']);
  const agentTranscriptPath = optionalString(record['agent_transcript_path']);
  const blockReason = blockReasonOf(hookEventName, record['tool_name']);
  const asksOpenQuestion =
    hookEventName === 'PostToolUse' &&
    record['tool_name'] === OPEN_QUESTION_TOOL;
  const ask =
    (blockReason || asksOpenQuestion) && blockAsk(hookEventName, record);
  const durationMs = record['duration_ms'];
  const occurredAt = optionalString(record['occurred_at']);
  return {
    hookEventName,
    sessionId,
    ...(transcriptPath && { transcriptPath }),
    ...(cwd && { cwd }),
    directories,
    ...(named.length > directories.length && {
      directoriesTruncated: true as const,
    }),
    ...(source && { source }),
    ...(reason && { reason }),
    ...(model && { model }),
    ...(agentId && { agentId }),
    ...(agentTranscriptPath && { agentTranscriptPath }),
    ...(blockReason && { blockReason }),
    ...(ask && { blockAsk: ask }),
    ...(asksOpenQuestion && { asksOpenQuestion }),
    ...(hookEventName === 'StopFailure' && {
      stopFailureReason: sessionStopFailureReason(record['error']),
    }),
    ...(typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs >= 0 && { durationMs }),
    ...(occurredAt && { occurredAt }),
    isSubagent: agentId !== undefined,
  };
}
