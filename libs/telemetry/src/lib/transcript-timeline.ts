import type { Action } from '@assistant-ui/trajectory';
import { antigravityFold } from '@assistant-ui/trajectory/convert';

import { extractAntigravityUserRequest } from './antigravity-transcript-adapter';
import {
  gooseToolRequest,
  gooseToolResponse,
} from './goose-transcript-adapter';
import {
  isOpenclawCopy,
  openclawNestedTool,
} from './openclaw-transcript-adapter';
import { SessionAgent } from './types';
import {
  asArray,
  asBoolean,
  asRecord,
  asString,
  claudeMessage,
} from './unknown-value';

/**
 * Agents whose archived transcripts {@link parseTranscriptTimeline} actually
 * understands. OpenCode exports use a single JSON envelope of messages.
 * Claude and Codex use JSONL. Codex's raw rollout JSONL uses a different line shape
 * (`session_meta`/`turn_context`/`event_msg` envelopes wrapping a `payload`
 * — see `codex-transcript-adapter.ts`) than Claude Code's
 * `message.role`/`message.content` shape, so each has an explicit parsing
 * branch below. `TRANSCRIPT_ADAPTERS` answers "can we summarize this?";
 * this list separately answers "can we render it as a timeline?". Conflating
 * those capabilities was
 * exactly Bug 3 in agent-lcars#645 (the console gated timeline rendering on
 * a literal `=== 'claude-code'` check that happened to match this list's
 * current contents by coincidence, not by reading it).
 *
 * `isRenderableTranscriptAgent` is this list's read side, and
 * `session-doc.ts`'s `buildSessionDoc` is its one write side — see that
 * function's `renderable` field. Extend this list only alongside a genuine
 * parsing branch for the new format below, backed by real fixtures of that
 * agent's raw lines (see `transcript-timeline.spec.ts`) — never just to flip
 * the flag on and hope the existing Claude-Code-shaped parsing happens to
 * produce something plausible for a format it was never written to read.
 */
export const RENDERABLE_TRANSCRIPT_AGENTS: readonly SessionAgent[] = [
  'claude-code',
  'codex',
  'opencode',
  'antigravity',
  'pi',
  'openclaw',
  'goose',
];

/** Whether {@link parseTranscriptTimeline} can render this agent's raw
 * transcript lines as a timeline — see {@link RENDERABLE_TRANSCRIPT_AGENTS}. */
export function isRenderableTranscriptAgent(agent: SessionAgent): boolean {
  return RENDERABLE_TRANSCRIPT_AGENTS.includes(agent);
}

export interface TranscriptTextEvent {
  kind: 'text';
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}

export interface TranscriptToolUseEvent {
  kind: 'tool_use';
  callId?: string;
  name: string;
  /** JSON-stringified input in full - never the live object. The rendering
   * layer collapses long blocks; it never receives a cut copy. */
  inputJson: string;
  timestamp?: string;
}

export interface TranscriptToolResultEvent {
  kind: 'tool_result';
  callId?: string;
  isError?: boolean;
  /** Stringified content in full - tool_result content can be a plain
   * string or a content-block array; both are flattened to text here. */
  content: string;
  timestamp?: string;
}

export interface TranscriptResultEvent {
  kind: 'result';
  subtype: string;
  isError: boolean;
  timestamp?: string;
}

/** A contiguous run of `isSidechain: true` lines (one Task subagent's
 * activity), collapsed into a single timeline entry rather than interleaved
 * event-by-event with the main chain. */
export interface TranscriptSidechainGroupEvent {
  kind: 'sidechain-group';
  events: TranscriptTimelineEvent[];
  /** Set on a paginated page's leading sidechain group when the preceding page
   * ended mid-sidechain under the carry-state fallback, signaling the incremental
   * viewer to merge `events` into the previous page's trailing sidechain group. */
  continuesPrevious?: boolean;
}

export type TranscriptTimelineEvent =
  | TranscriptTextEvent
  | TranscriptToolUseEvent
  | TranscriptToolResultEvent
  | TranscriptResultEvent
  | TranscriptSidechainGroupEvent;

export interface ParsedTranscriptTimeline {
  events: TranscriptTimelineEvent[];
  /** True when at least one line was malformed JSON or an unrecognized
   * shape and was skipped - surfaced as a soft warning by the caller, never
   * thrown (matches reducer.ts's tolerance). */
  hadUnparseableLines: boolean;
}

/** Bounded `O(1)` parser state carried in pagination cursors across byte-range
 * page boundaries when a turn or subagent sidechain spans a full page window. */
export interface TranscriptPageParseState {
  inSidechain?: boolean;
  /** True only when the currently open sidechain has already emitted `>= 1`
   * visible timeline event onto a prior page; prevents merging a brand-new
   * sidechain group into an earlier completed group when a metadata-only
   * separator closed the first group and the new group opened with progress-only
   * lines. */
  sidechainContributedEvents?: boolean;
  pendingCodexTurnHash?: string;
}

export interface ParseTranscriptTimelineChunkOptions {
  startOffset: number;
  eof: boolean;
  agent?: SessionAgent;
  initialState?: TranscriptPageParseState;
}

export interface ParsedTranscriptTimelineChunk extends ParsedTranscriptTimeline {
  nextOffset: number;
  nextState: TranscriptPageParseState;
}

/**
 * Pure ECMAScript dual-lane fingerprint (`role + length + 2x53-bit cyrb53`)
 * so `@agent-lcars/telemetry` stays browser-safe (`platform:shared`) while
 * keeping Codex cross-page turn deduplication compact (`O(1)` cursor size).
 */
export function hashCodexTextTurn(
  role: 'user' | 'assistant',
  text: string,
): string {
  let h1 = role === 'user' ? 0xdeadbeef : 0xabcdef01;
  let h2 = role === 'user' ? 0x41c6ce57 : 0x1b873593;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hi = (h2 >>> 0).toString(36);
  const lo = (h1 >>> 0).toString(36);
  return `${role[0]}:${text.length.toString(36)}:${hi}:${lo}`;
}

function contentToText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }
  const blocks = asArray(content);
  if (!blocks) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of blocks) {
    const record = asRecord(block);
    if (!record) continue;
    const text = asString(record['text']) ?? asString(record['content']);
    if (text) {
      parts.push(text);
    } else {
      // A nested tool_result content block, or anything else unrecognized -
      // still surface something rather than silently dropping it.
      parts.push(JSON.stringify(record));
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/**
 * Converts one parsed transcript line's `message.content` blocks into
 * timeline events. `role` disambiguates a `tool_result` (always carried in a
 * `user`-role message in Claude Code transcripts) from a genuine user text
 * turn.
 */
function eventsFromMessage(
  message: Record<string, unknown>,
  timestamp: string | undefined,
): TranscriptTimelineEvent[] {
  const role = asString(message['role']);
  const textContent = asString(message['content']);
  if (textContent && (role === 'user' || role === 'assistant')) {
    return [{ kind: 'text', role, text: textContent, timestamp }];
  }
  const content = asArray(message['content']);
  if (!content) {
    return [];
  }

  const events: TranscriptTimelineEvent[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record) continue;
    const type = asString(record['type']);

    if (type === 'text') {
      const text = asString(record['text']);
      if (text && (role === 'user' || role === 'assistant')) {
        events.push({ kind: 'text', role, text, timestamp });
      }
      continue;
    }

    if (type === 'tool_use') {
      const name = asString(record['name']);
      if (name) {
        events.push({
          kind: 'tool_use',
          callId: asString(record['id']),
          name,
          inputJson: JSON.stringify(record['input'] ?? {}, null, 2),
          timestamp,
        });
      }
      continue;
    }

    if (type === 'tool_result') {
      const text = contentToText(record['content']);
      events.push({
        kind: 'tool_result',
        callId: asString(record['tool_use_id']),
        isError: asBoolean(record['is_error']),
        content: text ?? JSON.stringify(record),
        timestamp,
      });
      continue;
    }
    // Unrecognized content block type - skipped, not fatal (see
    // hadUnparseableLines for the line-level equivalent).
  }
  return events;
}

function eventsFromPiLine(
  raw: Record<string, unknown>,
  timestamp?: string,
): TranscriptTimelineEvent[] {
  if (raw['type'] !== 'message') return [];
  const message = asRecord(raw['message']);
  const role = message?.['role'];
  const content = message?.['content'];
  if (role === 'toolResult')
    return [
      { kind: 'tool_result', content: contentToText(content) ?? '', timestamp },
    ];
  if (role !== 'user' && role !== 'assistant') return [];
  if (typeof content === 'string')
    return [{ kind: 'text', role, text: content, timestamp }];
  const events: TranscriptTimelineEvent[] = [];
  for (const block of asArray(content) ?? []) {
    const b = asRecord(block);
    const text = asString(b?.['text']);
    const name = asString(b?.['name']);
    if (b?.['type'] === 'text' && text)
      events.push({ kind: 'text', role, text, timestamp });
    if (role === 'assistant' && b?.['type'] === 'toolCall' && name)
      events.push({
        kind: 'tool_use',
        name,
        inputJson: JSON.stringify(b['arguments'] ?? {}, null, 2),
        timestamp,
      });
  }
  return events;
}

function eventsFromGooseLine(
  raw: Record<string, unknown>,
  timestamp?: string,
): TranscriptTimelineEvent[] {
  if (raw['type'] === 'failure') {
    const subtype = [asString(raw['message']), asString(raw['stderr'])]
      .filter(Boolean)
      .join('\n');
    return [{ kind: 'result', subtype, isError: true, timestamp }];
  }
  const message = asRecord(raw['message']);
  const role = message?.['role'];
  if (raw['type'] !== 'message' || (role !== 'user' && role !== 'assistant'))
    return [];
  // Goose adds context for the model alone, such as the time, to each turn.
  const visible = asRecord(message?.['metadata'])?.['userVisible'] !== false;
  const events: TranscriptTimelineEvent[] = [];
  for (const block of asArray(message?.['content']) ?? []) {
    const b = asRecord(block);
    const text = asString(b?.['text']);
    if (b?.['type'] === 'text' && text && visible)
      events.push({ kind: 'text', role, text, timestamp });
    const call = gooseToolRequest(b);
    if (call)
      events.push({
        kind: 'tool_use',
        callId: call.id,
        name: call.name,
        inputJson: JSON.stringify(call.arguments ?? {}, null, 2),
        timestamp,
      });
    const response = gooseToolResponse(b);
    if (response)
      events.push({
        kind: 'tool_result',
        callId: response.id,
        isError: response.isError,
        content: toolOutput(response.content),
        timestamp,
      });
  }
  return events;
}

/** Tool output as text, with an image named rather than spelled out. */
function toolOutput(content: unknown): string {
  const blocks = asArray(content);
  if (!blocks) return contentToText(content) ?? '';
  return (
    contentToText(
      blocks.map((block) => {
        const b = asRecord(block);
        return b?.['type'] === 'image'
          ? { text: `[image ${asString(b['mimeType']) ?? ''}]` }
          : block;
      }),
    ) ?? ''
  );
}

function eventsFromOpenclawLine(
  raw: Record<string, unknown>,
  timestamp?: string,
): TranscriptTimelineEvent[] {
  if (raw['type'] === 'custom_message') {
    // The run ended with no assistant message to carry the failure.
    const subtype = asString(raw['customType']);
    return subtype === 'run-failed-before-reply'
      ? [{ kind: 'result', subtype, isError: true, timestamp }]
      : [];
  }
  const message = asRecord(raw['message']);
  if (raw['type'] !== 'message' || !message || isOpenclawCopy(raw)) return [];
  const nested = openclawNestedTool(message);
  if (nested)
    return [
      {
        kind: 'tool_use',
        callId: nested.callId,
        name: nested.name,
        inputJson: JSON.stringify(nested.input ?? {}, null, 2),
        timestamp,
      },
      {
        kind: 'tool_result',
        callId: nested.callId,
        isError: nested.isError,
        content: toolOutput(nested.content),
        timestamp,
      },
    ];
  const role = message['role'];
  const content = message['content'];
  if (role === 'toolResult')
    return [
      {
        kind: 'tool_result',
        callId: asString(message['toolCallId']),
        isError: asBoolean(message['isError']),
        content: toolOutput(content),
        timestamp,
      },
    ];
  if (role !== 'user' && role !== 'assistant') return [];
  const events: TranscriptTimelineEvent[] = [];
  const blocks =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : (asArray(content) ?? []);
  for (const block of blocks) {
    const b = asRecord(block);
    const text = asString(b?.['text']);
    const name = asString(b?.['name']);
    if (b?.['type'] === 'text' && text)
      events.push({ kind: 'text', role, text, timestamp });
    if (role === 'assistant' && b?.['type'] === 'toolCall' && name)
      events.push({
        kind: 'tool_use',
        callId: asString(b['id']),
        name,
        inputJson: JSON.stringify(b['arguments'] ?? {}, null, 2),
        timestamp,
      });
  }
  const stop = role === 'assistant' ? message['stopReason'] : undefined;
  if (stop === 'error' || stop === 'aborted')
    events.push({ kind: 'result', subtype: stop, isError: true, timestamp });
  return events;
}

function appendItems<T>(target: T[], items: readonly T[]): void {
  for (let i = 0; i < items.length; i += 1) {
    target.push(items[i]);
  }
}

function codexTextEvent(
  role: 'user' | 'assistant',
  text: unknown,
  timestamp: string | undefined,
): TranscriptTextEvent[] {
  const value = asString(text);
  return value ? [{ kind: 'text', role, text: value, timestamp }] : [];
}

/** Codex has no error flag. It says so at the start of the output, or in the
 * line of each command a script ran. Text that a command printed is escaped
 * inside that line, so it cannot match. */
const CODEX_FAILURE =
  /^Script failed\b|(?:^|"value":)\{"chunk_id":"[^"]*","wall_time_seconds":[^,]*,"exit_code":-?[1-9]/mu;

/** Converts a Codex rollout envelope into zero or more shared timeline events. */
function eventsFromCodexLine(
  raw: Record<string, unknown>,
  timestamp: string | undefined,
): TranscriptTimelineEvent[] {
  const lineType = asString(raw['type']);
  const payload = asRecord(raw['payload']);
  if (!payload) return [];

  const payloadType = asString(payload['type']);
  if (lineType === 'event_msg') {
    if (payloadType === 'user_message') {
      return codexTextEvent('user', payload['message'], timestamp);
    }
    if (payloadType === 'agent_message') {
      return codexTextEvent('assistant', payload['message'], timestamp);
    }
    if (payloadType === 'task_complete') {
      return [
        { kind: 'result', subtype: 'success', isError: false, timestamp },
      ];
    }
    if (payloadType === 'turn_aborted') {
      return [
        { kind: 'result', subtype: 'turn_aborted', isError: true, timestamp },
      ];
    }
    return [];
  }

  if (lineType !== 'response_item') return [];

  if (payloadType === 'message') {
    const role = asString(payload['role']);
    if (role !== 'user' && role !== 'assistant') return [];
    const events: TranscriptTimelineEvent[] = [];
    for (const block of asArray(payload['content']) ?? []) {
      const record = asRecord(block);
      if (!record) continue;
      const text = asString(record['text']);
      if (text) appendItems(events, codexTextEvent(role, text, timestamp));
    }
    return events;
  }

  if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
    const name = asString(payload['name']);
    if (!name) return [];
    const input = payload['arguments'] ?? payload['input'] ?? {};
    const inputJson =
      typeof input === 'string' ? input : JSON.stringify(input, null, 2);
    return [
      {
        kind: 'tool_use',
        callId: asString(payload['call_id']),
        name,
        inputJson,
        timestamp,
      },
    ];
  }

  if (
    payloadType === 'function_call_output' ||
    payloadType === 'custom_tool_call_output'
  ) {
    const content =
      contentToText(payload['output']) ??
      JSON.stringify(payload['output'] ?? '');
    return [
      {
        kind: 'tool_result',
        callId: asString(payload['call_id']),
        content,
        ...(CODEX_FAILURE.test(content) && { isError: true }),
        timestamp,
      },
    ];
  }

  return [];
}

// Give each page its own fold. No persisted files are resolved from the
// supplied log. The byte position keeps generated IDs unique across pages.
function antigravityReader() {
  const fold = antigravityFold({
    path: 'brain/session/.system_generated/logs/transcript_full.jsonl',
    session: 'session',
  });
  const ids = new WeakMap<Action, string>();
  const seen = new WeakSet<Action>();
  return (
    raw: Record<string, unknown>,
    line: string,
    offset: number,
    timestamp?: string,
  ): TranscriptTimelineEvent[] => {
    const type = raw['type'];
    const content = asString(raw['content']);
    if (type === 'USER_INPUT' && raw['source'] === 'USER_EXPLICIT') {
      const text = content && extractAntigravityUserRequest(content);
      return text ? [{ kind: 'text', role: 'user', text, timestamp }] : [];
    }
    const run = type === 'GENERIC' && raw['source'] === 'MODEL';
    if (type !== 'PLANNER_RESPONSE' && !run) return [];
    // Older agy logs omit the planner source and accept string arguments.
    fold.line(
      raw['source'] === 'MODEL'
        ? line
        : JSON.stringify({ ...raw, source: 'MODEL' }),
      offset,
    );
    const { changed } = fold.takeChanges();
    if (run) {
      for (const step of changed)
        for (const action of step.actions ?? []) {
          if (!action.output || seen.has(action)) continue;
          seen.add(action);
          return [
            {
              kind: 'tool_result',
              callId: ids.get(action),
              content: content || action.error?.message || '',
              isError: action.errored,
              timestamp,
            },
          ];
        }
      // Page boundaries can separate a result from its call.
      const status = asString(raw['status']) ?? '';
      const failed = ['ERROR', 'INVALID', 'CANCELED'].includes(status);
      const output =
        content || asString(raw['error']) || (failed ? status : '');
      return output
        ? [
            {
              kind: 'tool_result',
              content: output,
              timestamp,
              ...(failed && { isError: true }),
            },
          ]
        : [];
    }
    const events: TranscriptTimelineEvent[] = [];
    const sourceCalls = (asArray(raw['tool_calls']) ?? [])
      .map(asRecord)
      .filter(Boolean);
    for (const step of changed) {
      for (const part of step.content ?? [])
        if (part.type === 'text' && part.text?.trim())
          events.push({
            kind: 'text',
            role: 'assistant',
            text: part.text,
            timestamp,
          });
      for (const [index, action] of (step.actions ?? []).entries()) {
        const callId = offset + '-' + index;
        ids.set(action, callId);
        const args = sourceCalls[index]?.['args'];
        if (!sourceCalls[index]?.['name']) continue;
        events.push({
          kind: 'tool_use',
          name: action.name ?? 'tool',
          callId,
          inputJson:
            typeof args === 'string'
              ? args
              : JSON.stringify(args ?? action.arguments ?? {}, null, 2),
          timestamp,
        });
      }
    }
    return events;
  };
}

function openCodeTime(value: unknown): string | undefined {
  if (typeof value !== 'number') return undefined;
  return new Date(value).toJSON() ?? undefined;
}

// Only text blocks are transcript output. Files and arbitrary metadata must
// not pass through the generic JSON fallback in contentToText.
function openCodeOutput(state: Record<string, unknown>): string | undefined {
  const output = asString(state['output']);
  if (output !== undefined) return output;
  const text: string[] = [];
  for (const item of asArray(state['content']) ?? []) {
    const block = asRecord(item);
    if (block?.['type'] === 'text' && typeof block['text'] === 'string')
      text.push(block['text']);
  }
  return text.length ? text.join('\n') : undefined;
}

function openCodeTool(
  part: Record<string, unknown>,
  timestamp: string | undefined,
): TranscriptTimelineEvent[] {
  const name = asString(part['name']) ?? asString(part['tool']);
  // The metadata archive omits state when no timestamps exist.
  const state = part['state'] === undefined ? {} : asRecord(part['state']);
  if (!name || !state) return [];
  const time = asRecord(state['time']) ?? asRecord(part['time']);
  const callId = asString(part['callID']) ?? asString(part['id']);
  const events: TranscriptTimelineEvent[] = [
    {
      kind: 'tool_use',
      callId,
      name,
      inputJson:
        state['input'] === undefined
          ? '[Tool input redacted or absent]'
          : JSON.stringify(state['input'], null, 2),
      timestamp:
        openCodeTime(time?.['start'] ?? time?.['ran'] ?? time?.['created']) ??
        timestamp,
    },
  ];
  if (state['status'] !== 'completed' && state['status'] !== 'error')
    return events;
  const error = state['error'];
  let isError = state['status'] === 'error';
  if (!isError && (name === 'shell' || name === 'bash')) {
    const metadata = asRecord(state['metadata']);
    if (metadata?.['status'] === 'running') return events;
    const exit = metadata?.['exit'];
    isError =
      (typeof exit === 'number' && exit !== 0) ||
      exit === null ||
      metadata?.['timeout'] === true ||
      metadata?.['killed'] === true ||
      !!asString(metadata?.['signal']);
  }
  const content =
    (isError
      ? (asString(error) ?? asString(asRecord(error)?.['message']))
      : undefined) ?? openCodeOutput(state);
  if (isError || content !== undefined) {
    events.push({
      kind: 'tool_result',
      callId,
      isError,
      content: content ?? '[Tool output redacted or absent]',
      timestamp:
        openCodeTime(time?.['end'] ?? time?.['completed']) ?? timestamp,
    });
  }
  return events;
}

/** The metadata archive uses the 1.x envelope even for 2.x sessions. */
function parseOpenCodeTimeline(rawContent: string): ParsedTranscriptTimeline {
  const events: TranscriptTimelineEvent[] = [];
  let hadUnparseableLines = false;
  let raw: Record<string, unknown> | undefined;
  try {
    raw = asRecord(JSON.parse(rawContent));
  } catch {
    return { events, hadUnparseableLines: true };
  }
  const info = asRecord(raw?.['info']);
  const messages = asArray(raw?.['messages']);
  if (!asString(info?.['id']) || !messages) {
    return { events, hadUnparseableLines: true };
  }
  for (const value of messages) {
    const message = asRecord(value);
    if (!message) {
      hadUnparseableLines = true;
      continue;
    }
    const flat = message['info'] === undefined;
    const meta = flat ? message : asRecord(message['info']);
    const role = flat ? meta?.['type'] : meta?.['role'];
    const timestamp = openCodeTime(asRecord(meta?.['time'])?.['created']);
    if (flat && role === 'idle') {
      const outcome = message['outcome'];
      if (
        outcome === 'succeeded' ||
        outcome === 'failed' ||
        outcome === 'interrupted'
      ) {
        events.push({
          kind: 'result',
          subtype: outcome,
          isError: outcome === 'failed',
          timestamp,
        });
      } else {
        hadUnparseableLines = true;
      }
      continue;
    }
    if (role !== 'user' && role !== 'assistant') {
      // Flat exports interleave turns with system, synthetic and bookkeeping records.
      if (!flat || typeof role !== 'string') hadUnparseableLines = true;
      continue;
    }
    const prompt =
      flat && role === 'user' ? asString(message['text']) : undefined;
    const parts = asArray(message[flat ? 'content' : 'parts']);
    if (prompt) events.push({ kind: 'text', role, text: prompt, timestamp });
    if (!parts && prompt === undefined) {
      hadUnparseableLines = true;
      continue;
    }
    if (!prompt && !parts?.length) {
      events.push({
        kind: 'text',
        role,
        text: '[Archived turn: content redacted or absent]',
        timestamp,
      });
    }
    for (const value of parts ?? []) {
      const part = asRecord(value);
      if (!part || typeof part['type'] !== 'string') {
        hadUnparseableLines = true;
      } else if (part['type'] === 'text' && part['synthetic'] !== true) {
        const text = asString(part['text']);
        if (text === undefined) hadUnparseableLines = true;
        else if (text) events.push({ kind: 'text', role, text, timestamp });
      } else if (part['type'] === 'tool' && role === 'assistant') {
        const tool = openCodeTool(part, timestamp);
        if (!tool.length) hadUnparseableLines = true;
        else events.push(...tool);
      }
    }
  }
  return { events, hadUnparseableLines };
}

function updatePendingToolResults(
  current: number,
  emitted: readonly TranscriptTimelineEvent[],
): number {
  if (emitted.length === 0) return current;
  let toolUses = 0;
  let toolResults = 0;
  for (const event of emitted) {
    if (event.kind === 'tool_use') toolUses += 1;
    else if (event.kind === 'tool_result') toolResults += 1;
  }
  if (toolUses > 0 || toolResults > 0) {
    // Parallel calls accumulate with those still outstanding, so a page never
    // ends after result A while call B still awaits its result.
    return Math.max(0, current + toolUses - toolResults);
  }
  // A plain user/assistant text turn or terminal result with no tool blocks
  // closes any interrupted tool call that never produced a tool_result.
  return 0;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

/**
 * Parses a raw UTF-8 JSONL byte chunk from `[startOffset, ...)` with smart
 * page-boundary snapping and `O(1)` cross-page state fallback:
 *
 * 1. When `!eof`, slices at the last `\n` (`0x0a`) so partial UTF-8 sequences
 *    and incomplete trailing JSONL lines are never parsed.
 * 2. When `!eof` and the chunk ends mid-sidechain, right after a `tool_use`
 *    awaiting its `tool_result`, or right after a Codex `event_msg` awaiting
 *    its duplicate `response_item`, snaps `nextOffset` back to the latest
 *    earlier safe cut point in the chunk that already produced `>= 1` event.
 * 3. When a single giant sidechain or turn spans the entire chunk so snapping
 *    back would produce zero events, advances `nextOffset` to `lastNewline + 1`
 *    and carries `inSidechain` / `pendingCodexTurnHash` in `nextState`.
 */
export function parseTranscriptTimelineChunk(
  chunk: Uint8Array,
  options: ParseTranscriptTimelineChunkOptions,
): ParsedTranscriptTimelineChunk {
  const { startOffset, eof, agent = 'claude-code', initialState } = options;

  if (agent === 'opencode') {
    const decoded = utf8Decoder.decode(chunk);
    const parsed = parseOpenCodeTimeline(decoded);
    return {
      ...parsed,
      nextOffset: startOffset + chunk.length,
      nextState: {},
    };
  }

  if (chunk.length === 0) {
    return {
      events: [],
      hadUnparseableLines: false,
      nextOffset: startOffset,
      nextState: initialState ? { ...initialState } : {},
    };
  }

  let usable = chunk;
  if (!eof) {
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      return {
        events: [],
        hadUnparseableLines: false,
        nextOffset: startOffset,
        nextState: initialState ? { ...initialState } : {},
      };
    }
    usable = chunk.subarray(0, lastNewline + 1);
  }

  return parseRecords(usable, options);
}

// Already-decoded whole logs need no cursor. Avoid a second log-sized UTF-8
// buffer and a decode per line. Byte pages and Antigravity (which uses byte
// positions to identify calls) always take the Uint8Array path.
function parseRecords(
  usable: Uint8Array | string,
  options: ParseTranscriptTimelineChunkOptions,
): ParsedTranscriptTimelineChunk {
  const { startOffset, eof, agent = 'claude-code', initialState } = options;
  const text = typeof usable === 'string';
  const events: TranscriptTimelineEvent[] = [];
  let currentSidechain: TranscriptTimelineEvent[] | undefined =
    agent === 'claude-code' && initialState?.inSidechain ? [] : undefined;
  let sidechainContinuesPrevious = Boolean(
    agent === 'claude-code' &&
    initialState?.inSidechain &&
    initialState?.sidechainContributedEvents,
  );
  let hadUnparseableLines = false;
  let lastCodexTurnHash =
    agent === 'codex' ? initialState?.pendingCodexTurnHash : undefined;
  let pendingToolResults = 0;
  let awaitingCodexDuplicate = false;

  interface SafeCutSnapshot {
    nextOffset: number;
    eventsCount: number;
    hadUnparseableLines: boolean;
    pendingCodexTurnHash?: string;
  }
  let lastSafeCut: SafeCutSnapshot | undefined;

  const closeSidechain = () => {
    if (currentSidechain && currentSidechain.length > 0) {
      events.push({
        kind: 'sidechain-group',
        events: currentSidechain,
        ...(sidechainContinuesPrevious && { continuesPrevious: true }),
      });
    }
    currentSidechain = undefined;
    sidechainContinuesPrevious = false;
  };

  const readAntigravity =
    agent === 'antigravity' ? antigravityReader() : undefined;
  let lineStart = 0;
  while (lineStart < usable.length) {
    const nl = text
      ? usable.indexOf('\n', lineStart)
      : usable.indexOf(0x0a, lineStart);
    const lineEnd = nl === -1 ? usable.length : nl;
    const nextByteOffset =
      nl === -1 ? startOffset + usable.length : startOffset + nl + 1;
    const line = text
      ? usable.slice(lineStart, lineEnd)
      : utf8Decoder.decode(usable.subarray(lineStart, lineEnd));
    lineStart = nl === -1 ? usable.length : nl + 1;

    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      hadUnparseableLines = true;
      continue;
    }

    const raw = asRecord(parsed);
    if (!raw) {
      hadUnparseableLines = true;
      continue;
    }

    const timestamp = asString(raw['timestamp']) ?? asString(raw['created_at']);
    if (
      readAntigravity ||
      agent === 'pi' ||
      agent === 'openclaw' ||
      agent === 'goose'
    ) {
      const lineEvents = readAntigravity
        ? readAntigravity(raw, trimmed, nextByteOffset, timestamp)
        : agent === 'openclaw'
          ? eventsFromOpenclawLine(raw, timestamp)
          : agent === 'goose'
            ? eventsFromGooseLine(raw, timestamp)
            : eventsFromPiLine(raw, timestamp);
      appendItems(events, lineEvents);
      pendingToolResults = updatePendingToolResults(
        pendingToolResults,
        lineEvents,
      );
    } else if (agent === 'codex') {
      const lineType = asString(raw['type']);
      const payloadType = asString(asRecord(raw['payload'])?.['type']);
      const lineEvents = eventsFromCodexLine(raw, timestamp);
      const acceptedLineEvents: TranscriptTimelineEvent[] = [];
      for (const event of lineEvents) {
        if (event.kind === 'text') {
          const turnHash = hashCodexTextTurn(event.role, event.text);
          // Codex currently persists a message as both an event_msg and a
          // response_item. They are adjacent once metadata-only envelopes are
          // ignored; render the turn once while still accepting either shape.
          if (turnHash === lastCodexTurnHash) {
            continue;
          }
          lastCodexTurnHash = turnHash;
          acceptedLineEvents.push(event);
          events.push(event);
        } else {
          lastCodexTurnHash = undefined;
          acceptedLineEvents.push(event);
          events.push(event);
        }
      }
      pendingToolResults = updatePendingToolResults(
        pendingToolResults,
        acceptedLineEvents,
      );
      if (
        lineType === 'event_msg' &&
        (payloadType === 'user_message' || payloadType === 'agent_message') &&
        lineEvents.length > 0
      ) {
        awaitingCodexDuplicate = true;
      } else if (
        (lineType === 'response_item' && payloadType === 'message') ||
        acceptedLineEvents.length > 0
      ) {
        awaitingCodexDuplicate = false;
      }
    } else {
      const isSidechain = asBoolean(raw['isSidechain']) ?? false;
      const target = isSidechain ? (currentSidechain ??= []) : events;

      if (!isSidechain) {
        closeSidechain();
      }

      const emittedTopLevel: TranscriptTimelineEvent[] = [];
      if (asString(raw['type']) === 'result') {
        const subtype = asString(raw['subtype']);
        const isError = asBoolean(raw['is_error']);
        if (subtype !== undefined && isError !== undefined) {
          const resultEvent: TranscriptResultEvent = {
            kind: 'result',
            subtype,
            isError,
            timestamp,
          };
          target.push(resultEvent);
          if (!isSidechain) emittedTopLevel.push(resultEvent);
        }
      } else {
        const message = claudeMessage(raw);
        if (message) {
          const messageEvents = eventsFromMessage(message, timestamp);
          appendItems(target, messageEvents);
          if (!isSidechain) appendItems(emittedTopLevel, messageEvents);
        }
      }

      if (!isSidechain) {
        pendingToolResults = updatePendingToolResults(
          pendingToolResults,
          emittedTopLevel,
        );
      }
    }

    if (
      !eof &&
      currentSidechain === undefined &&
      pendingToolResults === 0 &&
      !awaitingCodexDuplicate &&
      events.length > 0
    ) {
      lastSafeCut = {
        nextOffset: nextByteOffset,
        eventsCount: events.length,
        hadUnparseableLines,
        ...(agent === 'codex' &&
          lastCodexTurnHash && { pendingCodexTurnHash: lastCodexTurnHash }),
      };
    }
  }

  if (eof) {
    closeSidechain();
    return {
      events,
      hadUnparseableLines,
      nextOffset: startOffset + usable.length,
      nextState: {},
    };
  }

  const endIsSafe =
    currentSidechain === undefined &&
    pendingToolResults === 0 &&
    !awaitingCodexDuplicate;

  if (!endIsSafe && lastSafeCut && lastSafeCut.nextOffset > startOffset) {
    events.length = lastSafeCut.eventsCount;
    return {
      events,
      hadUnparseableLines: lastSafeCut.hadUnparseableLines,
      nextOffset: lastSafeCut.nextOffset,
      nextState: lastSafeCut.pendingCodexTurnHash
        ? { pendingCodexTurnHash: lastSafeCut.pendingCodexTurnHash }
        : {},
    };
  }

  const stillInSidechain = currentSidechain !== undefined;
  const emittedInOpenSidechain =
    stillInSidechain &&
    (sidechainContinuesPrevious || (currentSidechain?.length ?? 0) > 0);
  closeSidechain();
  return {
    events,
    hadUnparseableLines,
    nextOffset: startOffset + usable.length,
    nextState: {
      ...(stillInSidechain && { inSidechain: true }),
      ...(emittedInOpenSidechain && { sidechainContributedEvents: true }),
      ...(agent === 'codex' &&
        lastCodexTurnHash && { pendingCodexTurnHash: lastCodexTurnHash }),
    },
  };
}

/**
 * Merges a newly fetched transcript page into the already-loaded timeline,
 * folding a leading `{ kind: 'sidechain-group', continuesPrevious: true }`
 * into the previous page's trailing `sidechain-group` so subagent runs that
 * span multiple pages remain a single disclosure block.
 */
export function mergeTranscriptTimelinePages(
  existing: readonly (TranscriptTimelineEvent | TranscriptElisionDivider)[],
  incoming: readonly TranscriptTimelineEvent[],
): (TranscriptTimelineEvent | TranscriptElisionDivider)[] {
  if (incoming.length === 0) {
    return existing.slice();
  }
  const merged = existing.slice();
  let startIndex = 0;
  const first = incoming[0];
  const lastExisting = merged.at(-1);
  if (
    first?.kind === 'sidechain-group' &&
    first.continuesPrevious &&
    lastExisting?.kind === 'sidechain-group'
  ) {
    merged[merged.length - 1] = {
      kind: 'sidechain-group',
      events: lastExisting.events.concat(first.events),
      ...(lastExisting.continuesPrevious && { continuesPrevious: true }),
    };
    startIndex = 1;
  } else if (first?.kind === 'sidechain-group' && first.continuesPrevious) {
    // Strip the transport marker if no trailing sidechain-group preceded it
    // (e.g. when the previous page's sidechain lines produced 0 events).
    merged.push({ kind: 'sidechain-group', events: first.events });
    startIndex = 1;
  }
  for (let i = startIndex; i < incoming.length; i += 1) {
    merged.push(incoming[i]);
  }
  return merged;
}

/**
 * Parses an archived transcript from a supported agent into a
 * flat, renderable timeline for a single session's detail page - a
 * different shape than `reduceTranscripts`' aggregated `SessionSummary`, but
 * deliberately reusing the same tolerant line-by-line approach and
 * `unknown-value.ts` helpers rather than a second bespoke JSON-walking loop:
 * unparseable JSON and unrecognized line shapes are skipped, never thrown.
 *
 * Sidechain (subagent) lines are collapsed: a contiguous run of
 * `isSidechain: true` lines becomes one `sidechain-group` timeline entry
 * instead of being interleaved with the main chain event-by-event - see
 * `TranscriptSidechainGroupEvent`.
 */
export function parseTranscriptTimeline(
  rawContent: string,
  agent: SessionAgent = 'claude-code',
): ParsedTranscriptTimeline {
  if (agent === 'opencode') return parseOpenCodeTimeline(rawContent);
  const { events, hadUnparseableLines } = parseRecords(
    agent === 'antigravity' ? utf8Encoder.encode(rawContent) : rawContent,
    { startOffset: 0, eof: true, agent },
  );
  return { events, hadUnparseableLines };
}

/** A run of middle events the page renders collapsed behind an expander.
 * It carries every event it stands for; nothing is dropped. */
export interface TranscriptElisionDivider {
  kind: 'elision';
  elidedCount: number;
  events: TranscriptTimelineEvent[];
}

/** Above this many top-level rendered events, the middle is collapsed. */
const ELISION_THRESHOLD = 400;
const ELISION_HEAD = 50;
const ELISION_TAIL = 200;

/**
 * Collapses the middle of a very long transcript (a busy issue-agent run can
 * span thousands of turns): the first {@link ELISION_HEAD} events (the
 * initial prompt/plan) and the last {@link ELISION_TAIL} (the outcome) stay
 * expanded and the rest move into one collapsed group the reader can open.
 * The full transcript is still in the page; only its initial display folds.
 */
export function elideTranscriptTimeline(
  events: TranscriptTimelineEvent[],
): (TranscriptTimelineEvent | TranscriptElisionDivider)[] {
  if (events.length <= ELISION_THRESHOLD) {
    return events;
  }
  const head = events.slice(0, ELISION_HEAD);
  const middle = events.slice(ELISION_HEAD, events.length - ELISION_TAIL);
  const tail = events.slice(events.length - ELISION_TAIL);
  return [
    ...head,
    { kind: 'elision', elidedCount: middle.length, events: middle },
    ...tail,
  ];
}

/** Type guard used by the rendering layer to distinguish an elision divider
 * from a real timeline event without a discriminated-union switch everywhere. */
export function isElisionDivider(
  entry: TranscriptTimelineEvent | TranscriptElisionDivider,
): entry is TranscriptElisionDivider {
  return entry.kind === 'elision';
}
