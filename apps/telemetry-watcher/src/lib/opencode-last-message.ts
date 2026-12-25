import { RUN_MESSAGE_MAX_BYTES } from '@agent-lcars/dispatch-contracts';
import * as fs from 'fs';

/**
 * UTF-8 envelope for the extracted text: twice the Work API's whole-message
 * completion bound (`RUN_MESSAGE_MAX_BYTES`, 4 MiB). Every message the Work
 * API accepts is kept whole, so the direct runner measures a report exactly
 * (#2845); anything cut here is already more than twice over that bound and
 * still measures as oversize, so it is refused, never settled truncated.
 */
export const OPENCODE_LAST_MESSAGE_MAX_BYTES = 2 * RUN_MESSAGE_MAX_BYTES;

function boundUtf8Bytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.byteLength <= maxBytes
    ? text
    : buffer.subarray(0, maxBytes).toString('utf8');
}

function lastAssistantTextPart(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const messages = (parsed as Record<string, unknown>)['messages'];
  if (!Array.isArray(messages)) {
    return undefined;
  }

  let lastText: string | undefined;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as Record<string, unknown>;
    if (record['type'] !== 'assistant') continue;
    const parts = record['content'];
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const content = part as Record<string, unknown>;
      if (content['type'] === 'text' && typeof content['text'] === 'string') {
        lastText = content['text'];
      }
    }
  }
  return lastText;
}

/**
 * Read the last assistant text from the full runner export. The local
 * summary drops text, and a sanitized fallback cannot supply a closing turn.
 *
 * Fails soft throughout, matching the rest of this capture path: a missing
 * or unreadable file, malformed JSON, a non-object export, a `messages`
 * field that is missing or not an array, or an export with no assistant
 * `text` part all return `undefined` rather than throwing. A missing final
 * message must never fail the run — the round still has a real outcome, it
 * just renders without a turn (the same fail-soft shape Claude's `--print`
 * and Codex's `--output-last-message` already have when their own capture
 * comes up empty).
 */
export function extractLastAssistantText(
  exportPath: string,
  readFile: (path: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): string | undefined {
  let contents: string;
  try {
    contents = readFile(exportPath);
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return undefined;
  }

  const text = lastAssistantTextPart(parsed);
  return text === undefined
    ? undefined
    : boundUtf8Bytes(text, OPENCODE_LAST_MESSAGE_MAX_BYTES);
}
