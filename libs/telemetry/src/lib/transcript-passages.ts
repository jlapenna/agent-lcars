import { parseArchiveName } from './archived-file';
import { isClaudeSubagentSessionId } from './reducer';
import type { TranscriptTimelineEvent } from './transcript-timeline';
import type { SessionAgent } from './types';

/** docs/transcript-search.md describes each kind. */
export const PASSAGE_KINDS = [
  'user',
  'assistant',
  'call',
  'output',
  'error',
  'injected',
] as const;
export type PassageKind = (typeof PASSAGE_KINDS)[number];

export interface TranscriptPassage {
  position: number;
  part: number;
  at?: string;
  kind: PassageKind;
  subagent: boolean;
  tool?: string;
  call?: string;
  text: string;
}

export const PASSAGE_MAX_CHARS = 6000;
const PASSAGE_OVERLAP_CHARS = 200;

/** What a harness adds as a user message: tagged reminders and commands,
 * repository instructions, skills, and summaries of earlier context. */
const INJECTED =
  /^\s*(?:<[a-z]|# AGENTS\.md|Base directory for this skill:|This session is being continued from|Caveat: The messages below)/u;

/** Screenshots and other files an agent read, in base64 or base64url. */
const ENCODED = /[A-Za-z0-9+/_-]{400,}={0,2}/gu;
const ENCODED_MARK = '[binary data]';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function searchableText(raw: string): string {
  // The round trip replaces half characters, which BigQuery refuses.
  const text = decoder.decode(
    encoder.encode(
      raw.replaceAll(ENCODED, ENCODED_MARK).replaceAll('\u0000', ''),
    ),
  );
  return text.replaceAll(ENCODED_MARK, '').trim() ? text : '';
}

/** Splits long text into overlapping parts, never inside a character. */
function parts(text: string): string[] {
  const result: string[] = [];
  const isPairEnd = (index: number) => {
    const code = text.charCodeAt(index);
    return code >= 0xdc00 && code <= 0xdfff;
  };
  for (let start = 0; ;) {
    let end = Math.min(text.length, start + PASSAGE_MAX_CHARS);
    if (end < text.length && isPairEnd(end)) end -= 1;
    result.push(text.slice(start, end));
    if (end === text.length) return result;
    start = end - PASSAGE_OVERLAP_CHARS;
    if (isPairEnd(start)) start -= 1;
  }
}

/** Turns one file's events, given in order and in any number of batches, into
 * passages. */
export function passageReader(options: { subagent: boolean }) {
  const tools = new Map<string, string>();
  let position = 0;

  function* read(
    events: readonly TranscriptTimelineEvent[],
    subagent = options.subagent,
  ): Generator<TranscriptPassage> {
    for (const event of events) {
      if (event.kind === 'sidechain-group') {
        yield* read(event.events, true);
        continue;
      }
      if (event.kind === 'result') continue;
      let kind: PassageKind;
      let raw: string;
      let tool: string | undefined;
      if (event.kind === 'text') {
        raw = event.text;
        kind =
          event.role === 'user' && INJECTED.test(raw) ? 'injected' : event.role;
      } else if (event.kind === 'tool_use') {
        tool = event.name;
        if (event.callId) tools.set(event.callId, tool);
        kind = 'call';
        raw = event.inputJson;
      } else {
        tool = event.callId ? tools.get(event.callId) : undefined;
        kind = event.isError ? 'error' : 'output';
        raw = event.content;
      }
      const at = position;
      position += 1;
      const text = searchableText(raw);
      if (!text) continue;
      const time = event.timestamp ? Date.parse(event.timestamp) : NaN;
      for (const [part, piece] of parts(text).entries())
        yield {
          position: at,
          part,
          kind,
          subagent,
          ...(!Number.isNaN(time) && { at: new Date(time).toISOString() }),
          ...(tool && { tool }),
          ...(event.kind !== 'text' && event.callId && { call: event.callId }),
          text: piece,
        };
    }
  }
  return read;
}

/** What a stored tool output becomes: one passage, in as many parts as it
 * needs. */
export function outputPassages(
  raw: string,
  subagent: boolean,
): TranscriptPassage[] {
  const text = searchableText(raw);
  return text
    ? parts(text).map((piece, part) => ({
        position: 0,
        part,
        kind: 'output',
        subagent,
        text: piece,
      }))
    : [];
}

/** A file the index reads, and whose it is. */
export interface IndexedFile {
  /** A subagent's file belongs to its parent. */
  session: string;
  agent: SessionAgent;
  place: string;
  subagent: boolean;
  content: 'transcript' | 'output';
}

/** What the index makes of an archived object, or undefined for one it does not
 * read (docs/transcript-search.md). */
export function indexedFile(name: string): IndexedFile | undefined {
  const parsed = parseArchiveName(name);
  const file = parsed?.path.at(-1);
  if (!parsed || !file) return undefined;
  const { kind, place, agent, path } = parsed;
  const inFolder = path.slice(0, -1);
  const isSubagent = inFolder.includes('subagents');
  const stem = file.replace(/(?:\.export)?\.[a-z]+$/u, '');
  const owner =
    inFolder[0] !== undefined && inFolder[0] !== 'subagents'
      ? inFolder[0]
      : stem;
  const result = {
    session: isClaudeSubagentSessionId(owner)
      ? owner.slice(0, owner.indexOf('--subagent--'))
      : owner,
    agent,
    place,
    subagent: isSubagent || isClaudeSubagentSessionId(owner),
  };
  if (inFolder.at(-1) === 'tool-results')
    return file.endsWith('.txt') ? { ...result, content: 'output' } : undefined;
  const isTranscript =
    agent === 'opencode'
      ? file.endsWith('.json')
      : file.endsWith('.jsonl') && file !== 'trace.jsonl';
  const isKnownPlace = isSubagent
    ? inFolder.at(-1) === 'subagents'
    : inFolder.length === (kind === 'hosts' ? 1 : 0);
  return isTranscript && isKnownPlace
    ? { ...result, content: 'transcript' }
    : undefined;
}
