import { ClaudeBackgroundPublications } from './claude-background-publication';
import {
  findDeliverables,
  findQualifiedPRs,
  isDeliverableCommand,
  isPRPublicationCommand,
} from './deliverables';
import {
  classifyPlanFilePath,
  classifyProofFilePath,
  parseClaudeTodoWrite,
  parseMarkdownPlan,
  parseProofReport,
} from './plan-parser';
import {
  buildSessionPlan,
  mergeSessionPlans,
  type SessionPlan,
  type SessionPlanProof,
  type SessionPlanStep,
} from './session-plan';
import {
  selectSessionTitle,
  type SessionTitleSelection,
} from './session-title-selection';
import {
  reduceLines,
  type TranscriptReduction,
} from './transcript-adapter-types';
import {
  type QualifiedSessionPR,
  ReduceTranscriptOptions,
  SessionResult,
  SessionSummary,
  TokenUsage,
} from './types';
import {
  asArray,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  claudeMessage,
  isSafeIdentifier,
} from './unknown-value';
interface SessionState {
  sessionId: string;
  source: SessionSummary['source'];
  host?: string;
  cwd?: string;
  worktree?: string;
  branch?: string;
  model?: string;
  permissionMode?: string;
  startedAt?: string;
  lastActivityAt?: string;
  turns: number;
  seenAssistantMessageIds: Set<string>;
  toolCallCounts: Record<string, number>;
  tokens: TokenUsage;
  lastToolCall?: { name: string; timestamp: string };
  aiTitle?: string;
  /** The latest `/rename`. */
  customTitle?: string;
  firstUserPrompt?: string;
  qualifiedPRs: Map<string, QualifiedSessionPR>;
  publicationCandidates: Map<string, QualifiedSessionPR>;
  bridgeSessionIds: Set<string>;
  prNumbers: Set<number>;
  commitShas: Set<string>;
  totalCostUsd?: number;
  result?: SessionResult;
  // Bash tool_use id -> command, so a later tool_result can be checked
  // against isDeliverableCommand before its output is scanned.
  pendingBashCommands: Map<
    string,
    { command: string; assistantUuid?: string; isSidechain: boolean }
  >;
  backgroundPublications: ClaudeBackgroundPublications;
  toolPlan?: SessionPlan;
  filePlan?: SessionPlan;
  taskSteps: Map<string, SessionPlanStep>;
  taskOrder: string[];
  taskPlanUpdatedAt?: string;
  planProofs: SessionPlanProof[];
}

const CLAUDE_SUBAGENT_SEPARATOR = '--subagent--';
const CLAUDE_SUBAGENT_PATH_RE =
  /(?:^|[\\/])([^\\/]+)[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/;

export interface ClaudeSubagentIdentity {
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly sessionId: string;
}

/**
 * Collision-free Firestore/GCS session identifier for a standalone Claude Code
 * `Agent` subagent transcript (`<parentSessionId>/subagents/agent-<agentId>.jsonl`).
 * Claude Code writes the parent's `sessionId` onto every line of the subagent
 * JSONL alongside `agentId` and `isSidechain: true`, so keying by `raw.sessionId`
 * would overwrite the parent session document and its resumable GCS transcript.
 */
export function claudeSubagentSessionId(
  parentSessionId: string,
  agentId: string,
): string | undefined {
  if (
    !isSafeIdentifier(parentSessionId) ||
    !isSafeIdentifier(agentId) ||
    parentSessionId === agentId ||
    parentSessionId.includes(CLAUDE_SUBAGENT_SEPARATOR) ||
    agentId.includes(CLAUDE_SUBAGENT_SEPARATOR)
  ) {
    return undefined;
  }
  const combined = `${parentSessionId}${CLAUDE_SUBAGENT_SEPARATOR}${agentId}`;
  return isSafeIdentifier(combined) ? combined : undefined;
}

/**
 * The session that spawned `session`, or `undefined` for a root session.
 * Reads the persisted `parentSessionId`, and falls back to the parent encoded
 * in a standalone Claude Code subagent id for docs written before that field
 * existed (#3496).
 */
export function parentSessionIdOf(session: {
  sessionId: string;
  parentSessionId?: string;
}): string | undefined {
  if (session.parentSessionId) return session.parentSessionId;
  if (!isClaudeSubagentSessionId(session.sessionId)) return undefined;
  return session.sessionId.slice(
    0,
    session.sessionId.indexOf(CLAUDE_SUBAGENT_SEPARATOR),
  );
}

/** True when `sessionId` names a standalone Claude Code subagent session. */
export function isClaudeSubagentSessionId(sessionId: string): boolean {
  const idx = sessionId.indexOf(CLAUDE_SUBAGENT_SEPARATOR);
  if (idx <= 0 || !isSafeIdentifier(sessionId)) return false;
  const parent = sessionId.slice(0, idx);
  const child = sessionId.slice(idx + CLAUDE_SUBAGENT_SEPARATOR.length);
  return claudeSubagentSessionId(parent, child) === sessionId;
}

/**
 * Extracts and validates the parent/child identity encoded in a standalone
 * Claude Code subagent transcript path (`<parent>/subagents/agent-<id>.jsonl`).
 */
export function parseClaudeSubagentPath(
  filePath: string | undefined,
): ClaudeSubagentIdentity | undefined {
  if (!filePath) return undefined;
  const match = CLAUDE_SUBAGENT_PATH_RE.exec(filePath);
  if (!match) return undefined;
  const parentSessionId = match[1];
  const agentId = match[2];
  if (!parentSessionId || !agentId) return undefined;
  const sessionId = claudeSubagentSessionId(parentSessionId, agentId);
  if (!sessionId) return undefined;
  return { parentSessionId, agentId, sessionId };
}

function createState(sessionId: string, host?: string): SessionState {
  return {
    sessionId,
    source: 'cli',
    host,
    turns: 0,
    seenAssistantMessageIds: new Set(),
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    qualifiedPRs: new Map(),
    publicationCandidates: new Map(),
    bridgeSessionIds: new Set(),
    prNumbers: new Set(),
    commitShas: new Set(),
    pendingBashCommands: new Map(),
    backgroundPublications: new ClaudeBackgroundPublications(sessionId),
    taskSteps: new Map(),
    taskOrder: [],
    planProofs: [],
  };
}

function applyTimestamp(state: SessionState, timestamp: string | undefined) {
  if (!timestamp) {
    return;
  }
  if (!state.startedAt || timestamp < state.startedAt) {
    state.startedAt = timestamp;
  }
  if (!state.lastActivityAt || timestamp > state.lastActivityAt) {
    state.lastActivityAt = timestamp;
  }
}

/** Text the CLI adds as a user message: reminders, slash commands, tasks. */
const CLI_TEXT =
  /^\s*<(?:system-reminder|command-|local-command-|task-notification)/u;

function applyMessage(
  state: SessionState,
  message: Record<string, unknown>,
  isSidechain: boolean,
  standaloneSubagent: boolean,
  timestamp: string | undefined,
  raw: Record<string, unknown>,
) {
  const role = asString(message['role']);
  const model = asString(message['model']);
  if (model) {
    state.model = model;
  }

  const content = asArray(message['content']) ?? [];

  if (role === 'user') {
    const prompt = asString(message['content']);
    if (
      (!isSidechain || standaloneSubagent) &&
      !state.firstUserPrompt &&
      prompt &&
      raw['isMeta'] !== true &&
      !CLI_TEXT.test(prompt)
    ) {
      state.firstUserPrompt = prompt;
    }

    for (const block of content) {
      const record = asRecord(block);
      if (!record) {
        continue;
      }
      const blockType = asString(record['type']);

      if (
        (!isSidechain || standaloneSubagent) &&
        !state.firstUserPrompt &&
        blockType === 'text' &&
        raw['isMeta'] !== true &&
        asString(record['text']) &&
        !CLI_TEXT.test(asString(record['text']) ?? '')
      ) {
        state.firstUserPrompt = asString(record['text']);
      }

      if (blockType === 'tool_result') {
        const toolUseId = asString(record['tool_use_id']);
        const pending = toolUseId && state.pendingBashCommands.get(toolUseId);
        let command = pending && pending.command;
        let output = record['content'];
        if (toolUseId) state.pendingBashCommands.delete(toolUseId);
        if (
          command &&
          pending &&
          toolUseId &&
          !pending.isSidechain &&
          !isSidechain
        ) {
          if (
            isDeliverableCommand(command) &&
            state.backgroundPublications.start(
              raw,
              toolUseId,
              command,
              pending.assistantUuid,
            )
          )
            continue;
          const completed = state.backgroundPublications.finish(
            raw,
            command,
            record,
            pending.assistantUuid,
          );
          if (completed) ({ command, output } = completed);
        }
        if (command && isDeliverableCommand(command)) {
          const found = findDeliverables(output);
          if (record['is_error'] !== true)
            for (const pr of findQualifiedPRs(output))
              state.publicationCandidates.set(
                `${pr.repo.owner}/${pr.repo.name}#${pr.number}`,
                pr,
              );
          if (record['is_error'] !== true && isPRPublicationCommand(command))
            for (const pr of findQualifiedPRs(output))
              state.qualifiedPRs.set(
                `${pr.repo.owner}/${pr.repo.name}#${pr.number}`,
                pr,
              );
          for (const prNumber of found.prNumbers) {
            state.prNumbers.add(prNumber);
          }
          for (const sha of found.commitShas) {
            state.commitShas.add(sha);
          }
        }
      }
    }
  }

  if (role === 'assistant') {
    // Claude Code emits one row per streamed content block (thinking, text,
    // each tool use), but every row for the same API response repeats the
    // response's full usage object and message id. Count the response once;
    // tool blocks below still remain independently discoverable.
    const messageId = asString(message['id']);
    const isNewAssistantMessage =
      !messageId || !state.seenAssistantMessageIds.has(messageId);
    if (messageId) {
      state.seenAssistantMessageIds.add(messageId);
    }

    if ((!isSidechain || standaloneSubagent) && isNewAssistantMessage) {
      state.turns += 1;
    }

    const usage = asRecord(message['usage']);
    if (usage && isNewAssistantMessage) {
      state.tokens.inputTokens += asNumber(usage['input_tokens']) ?? 0;
      state.tokens.outputTokens += asNumber(usage['output_tokens']) ?? 0;
      state.tokens.cacheCreationTokens +=
        asNumber(usage['cache_creation_input_tokens']) ?? 0;
      state.tokens.cacheReadTokens +=
        asNumber(usage['cache_read_input_tokens']) ?? 0;
    }

    for (const block of content) {
      const record = asRecord(block);
      if (!record || asString(record['type']) !== 'tool_use') {
        continue;
      }
      const name = asString(record['name']);
      if (!name) {
        continue;
      }
      state.toolCallCounts[name] = (state.toolCallCounts[name] ?? 0) + 1;
      if (timestamp) {
        state.lastToolCall = { name, timestamp };
      }

      if (name === 'Bash') {
        const id = asString(record['id']);
        const input = asRecord(record['input']);
        const command = input && asString(input['command']);
        if (id && command) {
          state.pendingBashCommands.set(id, {
            command,
            assistantUuid:
              raw['type'] === 'assistant' ? asString(raw['uuid']) : undefined,
            isSidechain,
          });
        }
      } else if (name === 'TodoWrite') {
        const parsed = parseClaudeTodoWrite(record['input'], timestamp);
        if (parsed) state.toolPlan = parsed;
      } else if (name === 'TaskCreate') {
        const input = asRecord(record['input']);
        const subject = asString(input?.['subject']);
        if (subject) {
          const taskId = String(state.taskOrder.length + 1);
          state.taskOrder.push(taskId);
          state.taskSteps.set(taskId, { title: subject, status: 'pending' });
          state.taskPlanUpdatedAt = timestamp ?? state.taskPlanUpdatedAt;
        }
      } else if (name === 'TaskUpdate') {
        const input = asRecord(record['input']);
        const taskId = asString(input?.['taskId']);
        const existing = taskId ? state.taskSteps.get(taskId) : undefined;
        if (taskId && existing) {
          const rawStatus = asString(input?.['status'])?.toLowerCase();
          const status =
            rawStatus === 'completed'
              ? 'completed'
              : rawStatus === 'in_progress'
                ? 'in_progress'
                : rawStatus === 'deleted'
                  ? 'skipped'
                  : rawStatus === 'pending'
                    ? 'pending'
                    : existing.status;
          const subject = asString(input?.['subject']) ?? existing.title;
          state.taskSteps.set(taskId, { ...existing, title: subject, status });
          state.taskPlanUpdatedAt = timestamp ?? state.taskPlanUpdatedAt;
        }
      } else if (name === 'Write') {
        const input = asRecord(record['input']);
        const filePath = asString(input?.['file_path']);
        const contentText = asString(input?.['content']);
        if (filePath && contentText) {
          if (classifyPlanFilePath(filePath)) {
            const parsed = parseMarkdownPlan(contentText, {
              filePath,
              cwd: state.cwd,
              updatedAt: timestamp,
            });
            if (parsed) state.filePlan = parsed;
          } else if (classifyProofFilePath(filePath)) {
            const proof = parseProofReport(contentText, filePath, state.cwd);
            if (proof) state.planProofs.push(proof);
          }
        }
      }
    }
  }
}

function applyLine(
  state: SessionState,
  raw: Record<string, unknown>,
  standaloneSubagent = false,
) {
  const timestamp = asString(raw['timestamp']);
  applyTimestamp(state, timestamp);

  const isSidechain = asBoolean(raw['isSidechain']) ?? false;
  state.backgroundPublications.observe(raw);
  if (
    raw['type'] === 'bridge-session' &&
    !isSidechain &&
    raw['sessionId'] === state.sessionId
  ) {
    const bridge = asString(raw['bridgeSessionId']);
    // Claude's native bridge maps cse_ IDs to public session_ IDs. Never
    // infer this relationship from a tool result, PR link or model text.
    state.bridgeSessionIds.add(
      bridge && /^cse_[A-Za-z0-9_]{1,124}$/u.test(bridge)
        ? bridge.replace(/^cse_/u, 'session_')
        : '',
    );
  }

  const cwd = asString(raw['cwd']);
  if (cwd) {
    state.cwd = cwd;
  }
  const relocatedCwd = asString(raw['relocatedCwd']);
  if (relocatedCwd) {
    state.cwd = relocatedCwd;
  }

  const gitBranch = asString(raw['gitBranch']);
  if (gitBranch) {
    state.branch = gitBranch;
  }

  const permissionMode = asString(raw['permissionMode']);
  if (permissionMode) {
    state.permissionMode = permissionMode;
  }

  const worktreeSession = asRecord(raw['worktreeSession']);
  const worktreePath =
    worktreeSession && asString(worktreeSession['worktreePath']);
  if (worktreePath) {
    state.worktree = worktreePath;
  }

  const aiTitle = asString(raw['aiTitle']);
  if (aiTitle) {
    state.aiTitle = aiTitle;
  }
  if (raw['type'] === 'custom-title') {
    const customTitle = asString(raw['customTitle'])?.trim();
    if (customTitle) state.customTitle = customTitle;
  }

  // Per-turn cost, when the transcript line carries it (sibling of
  // `message`/`usage`, not inside them) — accumulated the same way Claude
  // Code's own cumulative session-cost tracking works, so it reads as a
  // running total during a still-live session, not just at the end.
  const costUsd = asNumber(raw['costUSD']);
  if (costUsd !== undefined) {
    state.totalCostUsd = (state.totalCostUsd ?? 0) + costUsd;
  }

  // Terminal result line (headless `-p`/stream-json runs only — see
  // SessionResult's doc comment in types.ts). Only one is expected per
  // session; a later one (shouldn't happen) simply wins.
  if (asString(raw['type']) === 'result') {
    const subtype = asString(raw['subtype']);
    const isError = asBoolean(raw['is_error']);
    if (subtype !== undefined && isError !== undefined) {
      state.result = { subtype, isError };
    }
  }

  const message = claudeMessage(raw);
  if (message) {
    applyMessage(
      state,
      message,
      isSidechain,
      standaloneSubagent,
      timestamp,
      raw,
    );
  }
}

function finalizeState(state: SessionState): SessionSummary {
  const titleSelection = resolveTitle(state);
  return {
    sessionId: state.sessionId,
    source: state.source,
    // This reducer only ever parses Claude Code's own transcript format
    // (see reduceTranscript(s)'s doc comment below), so every summary it
    // produces is unconditionally 'claude-code' — never inferred from the
    // transcript content itself. Other agents get their own adapter/reducer
    // (see transcript-adapter.ts) that stamps their own identity instead.
    agent: 'claude-code',
    ...(state.host && { host: state.host }),
    ...(state.cwd && { cwd: state.cwd }),
    ...(state.worktree && { worktree: state.worktree }),
    ...(state.branch && { branch: state.branch }),
    ...(state.model && { model: state.model }),
    ...(state.permissionMode && { permissionMode: state.permissionMode }),
    startedAt: state.startedAt ?? '',
    lastActivityAt: state.lastActivityAt ?? '',
    turns: state.turns,
    toolCallCounts: state.toolCallCounts,
    tokens: state.tokens,
    ...(state.lastToolCall && { lastToolCall: state.lastToolCall }),
    ...(titleSelection && {
      title: titleSelection.title,
      titleSource: titleSelection.source,
    }),
    // Claude Code occasionally emits a negative `costUSD` correction line
    // (e.g. netting out a retried/cancelled turn's earlier charge); summing
    // those against genuine charges can drive the running total below zero
    // for a session dominated by corrections, which isn't a meaningful
    // dollar figure - floor it at $0 rather than surfacing a negative cost.
    ...(state.totalCostUsd !== undefined && {
      totalCostUsd: Math.max(0, state.totalCostUsd),
    }),
    ...(state.result && { result: state.result }),
    ...(() => {
      const taskToolPlan =
        !state.toolPlan && state.taskOrder.length > 0
          ? buildSessionPlan({
              format: 'claude-plan',
              title: 'Claude tasks',
              steps: state.taskOrder
                .map((id) => state.taskSteps.get(id))
                .filter((s): s is SessionPlanStep => Boolean(s)),
              updatedAt: state.taskPlanUpdatedAt,
            })
          : state.toolPlan;
      const plan = mergeSessionPlans(
        state.filePlan,
        taskToolPlan,
        state.planProofs,
      );
      return plan ? { plan } : {};
    })(),
    deliverables: {
      ...(state.branch && { branch: state.branch }),
      prNumbers: Array.from(state.prNumbers),
      ...(state.qualifiedPRs.size > 0 && {
        qualifiedPRs: [...state.qualifiedPRs.values()],
      }),
      ...(state.publicationCandidates.size > 0 && {
        publicationCandidates: [...state.publicationCandidates.values()],
      }),
      ...(state.bridgeSessionIds.size === 1 &&
        !state.bridgeSessionIds.has('') && {
          claudeSessionId: [...state.bridgeSessionIds][0],
        }),
      commitShas: Array.from(state.commitShas),
    },
  };
}

function resolveTitle(state: SessionState): SessionTitleSelection | undefined {
  return selectSessionTitle({
    declared: state.customTitle,
    generated: state.aiTitle,
    inferred: state.firstUserPrompt,
  });
}

/**
 * Core line-by-line reduction shared by every entry point below. Operates on
 * already-split lines (any `Iterable<string>`) specifically so a caller that
 * already has a line array in hand — {@link reduceTranscriptLines}'s callers,
 * namely `claudeCodeAdapter.reduce` in transcript-adapter.ts — never pays for
 * a join-then-resplit round trip through a string-based API. That round trip
 * was cheap enough to miss in small unit tests but measurably slow (~5x) on
 * a per-file basis against a large (2MB+) real transcript — see
 * the watcher-side streaming reader, which bounds file-read memory.
 */
export function openClaudeReduction(
  options: ReduceTranscriptOptions = {},
): TranscriptReduction {
  const states = new Map<string, SessionState>();
  const seenUuids = new Set<string>();
  const subagent = parseClaudeSubagentPath(options.filePath);
  let sawSidechainRecord = false;
  let rejected = false;

  return {
    push(line) {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }

      const raw = asRecord(parsed);
      if (!raw) {
        return;
      }

      const rawSessionId = asString(raw['sessionId']);
      if (subagent) {
        // Real Claude Code 2.1.x subagent files include auxiliary lines
        // (`api-request*`, `data-flow-*`, `fork-context-ref`) without `isSidechain`
        // and may include id-less metadata lines (`queue-operation`, etc.).
        // Reject any conflicting parent/agent identity, explicit `isSidechain: false`,
        // or `isSidechain: true` record missing its bound identity; skip other
        // non-sidechain records and require >=1 verified sidechain record.
        const boundParentId = rawSessionId ?? asString(raw['parentSessionId']);
        const rawAgentId = asString(raw['agentId']);
        const sidechainFlag = raw['isSidechain'];
        if (
          (boundParentId !== undefined &&
            boundParentId !== subagent.parentSessionId) ||
          (rawAgentId !== undefined && rawAgentId !== subagent.agentId) ||
          sidechainFlag === false
        ) {
          rejected = true;
          return;
        }
        if (sidechainFlag !== true) {
          return;
        }
        if (
          boundParentId !== subagent.parentSessionId ||
          rawAgentId !== subagent.agentId
        ) {
          rejected = true;
          return;
        }
        sawSidechainRecord = true;
      }

      const sessionId = subagent ? subagent.sessionId : rawSessionId;
      if (!sessionId || !isSafeIdentifier(sessionId)) {
        return;
      }

      const uuid = asString(raw['uuid']);
      if (uuid) {
        if (seenUuids.has(uuid)) {
          return;
        }
        seenUuids.add(uuid);
      }

      const state =
        states.get(sessionId) ?? createState(sessionId, options.host);
      applyLine(state, raw, subagent !== undefined);
      states.set(sessionId, state);
    },
    read() {
      if (rejected || (subagent && !sawSidechainRecord)) {
        return [];
      }

      const summaries = Array.from(states.values()).map(finalizeState);
      return subagent
        ? summaries.map((summary) => ({
            ...summary,
            parentSessionId: subagent.parentSessionId,
          }))
        : summaries;
    },
    rejected: () => rejected,
  };
}

/**
 * Reduces one or more raw Claude Code transcript file contents (JSONL) into
 * a session summary per distinct `sessionId` found across all of them.
 * Pass multiple file contents, in chronological order, to correctly reduce
 * a resumed/compacted session that spans more than one file.
 *
 * Accepts any `Iterable<string>` (not just an array) so a caller with many
 * large files on disk can lazily yield one file's content at a time instead
 * of holding every file in memory simultaneously.
 */
export function reduceTranscripts(
  rawContents: Iterable<string>,
  options: ReduceTranscriptOptions = {},
): SessionSummary[] {
  function* linesFromContents() {
    for (const content of rawContents) {
      yield* content.split('\n');
    }
  }
  return reduceLines(openClaudeReduction(options), linesFromContents());
}

/**
 * Reduces a single file's already-split lines directly — the array a caller
 * gets from `content.split('\n')` (or, for `TranscriptAdapter.reduce`
 * implementations, the `lines` parameter itself) — without the join+resplit
 * {@link reduceTranscript}'s string-based API would otherwise force. See
 * {@link openClaudeReduction}'s doc comment for why this exists as its own entry
 * point rather than just being an implementation detail.
 */
export function reduceTranscriptLines(
  lines: Iterable<string>,
  options: ReduceTranscriptOptions = {},
): SessionSummary[] {
  return reduceLines(openClaudeReduction(options), lines);
}

/** Convenience wrapper around {@link reduceTranscripts} for a single file. */
export function reduceTranscript(
  rawContent: string,
  options: ReduceTranscriptOptions = {},
): SessionSummary[] {
  return reduceTranscripts([rawContent], options);
}
