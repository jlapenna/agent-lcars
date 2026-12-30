import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type ArtifactFileEntry,
  type ArtifactRecord,
  artifactRecordId,
  type ArtifactSummary,
  MAX_ARTIFACT_FILES,
} from '@agent-lcars/work';

import {
  type ArtifactFeedbackEnvelope,
  type OutlineCommentRecord,
  reconstructOutlineFeedback,
} from './feedback';
import { runProgram } from './run-program';
import type { ArtifactTransport } from './transport';

const DEFAULT_OUTLINE_ORIGIN = 'https://outline.lan.jlapenna.net';
const DEFAULT_VIEWER_URL = 'https://share.lan.jlapenna.net/share-viewer/';
const DEFAULT_COLLECTION = 'Shares';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.tsv': 'text/tab-separated-values',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.stl': 'model/stl',
  '.3mf': 'model/3mf',
  '.step': 'model/step',
  '.stp': 'model/step',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
};

/**
 * What `share-viewer` renders, apart from Markdown, which is inlined below.
 * tools/contract-tests/artifact-viewer-types.test.ts keeps this equal to the
 * viewer's own surfaces (docs/artifacts.md §5.2).
 */
export const VIEWABLE_EXTS: ReadonlySet<string> = new Set(
  [
    ...['html', 'htm', 'pdf', 'stl', '3mf', 'step', 'stp'],
    ...['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'],
    ...['csv', 'tsv', 'jsonl', 'ndjson', 'json'],
    ...['txt', 'log', 'diff', 'patch', 'yaml', 'yml', 'toml', 'ini', 'env'],
    ...['sql', 'py', 'ts', 'tsx', 'js', 'jsx', 'go', 'rs', 'sh', 'xml', 'css'],
  ].map((ext) => `.${ext}`),
);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
export const MARKDOWN_EXTS = new Set(['.md', '.markdown']);

/**
 * Reads the extension as the viewer's `extensionOf` does. `path.extname` finds
 * none in a dotfile such as `.env`, which the viewer renders.
 */
function fileExtension(filePath: string): string {
  const name = path.basename(filePath);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

const ASCII_PUNCTUATION = new Set(
  '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split(''),
);

type InlineToken =
  | { readonly kind: 'text'; readonly raw: string }
  | { readonly kind: 'code'; readonly raw: string }
  | {
      readonly kind: 'link';
      readonly raw: string;
      readonly label: string;
      readonly suffix: string;
    }
  | {
      readonly kind: 'boldDelim';
      readonly raw: '**';
      readonly canOpen: boolean;
      readonly canClose: boolean;
    };

function isUnicodeWhitespace(ch: string): boolean {
  return /^\s$/u.test(ch);
}

function isUnicodePunctuation(ch: string): boolean {
  return /^[\p{P}\p{S}]$/u.test(ch);
}

function prevCodePoint(text: string, index: number): string {
  if (index <= 0) return ' ';
  const slice = text.slice(Math.max(0, index - 2), index);
  const chars = [...slice];
  return chars.at(-1) ?? ' ';
}

function nextCodePoint(text: string, index: number): string {
  if (index >= text.length) return ' ';
  const cp = text.codePointAt(index);
  return cp === undefined ? ' ' : String.fromCodePoint(cp);
}

function scanInlineCodeSpan(
  text: string,
  start: number,
): { readonly end: number; readonly matched: boolean } {
  let openEnd = start;
  while (openEnd < text.length && text[openEnd] === '`') {
    openEnd += 1;
  }
  const tickCount = openEnd - start;
  let pos = openEnd;
  while (pos < text.length) {
    if (text[pos] !== '`') {
      pos += 1;
      continue;
    }
    let closeEnd = pos;
    while (closeEnd < text.length && text[closeEnd] === '`') {
      closeEnd += 1;
    }
    if (closeEnd - pos === tickCount) {
      return { end: closeEnd, matched: true };
    }
    pos = closeEnd;
  }
  return { end: openEnd, matched: false };
}

function tryParseInlineLink(
  text: string,
  start: number,
  failedStarts: Set<number>,
): {
  readonly end: number;
  readonly isImage: boolean;
  readonly label: string;
  readonly suffix: string;
  readonly hasCode: boolean;
} | null {
  if (failedStarts.has(start)) return null;
  const isImage = text[start] === '!' && text[start + 1] === '[';
  if (!isImage && text[start] !== '[') return null;
  const labelStart = start + (isImage ? 2 : 1);
  let i = labelStart;
  let bracketDepth = 1;
  let hasCode = false;
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const span = scanInlineCodeSpan(text, i);
      if (span.matched && !isImage) hasCode = true;
      i = span.end;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth === 0) break;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (bracketDepth !== 0 || text[i] !== ']' || text[i + 1] !== '(') {
    failedStarts.add(start);
    return null;
  }
  let j = i + 2;
  let parenDepth = 1;
  let inAngle = false;
  let quoteChar: '"' | "'" | null = null;
  while (j < text.length && parenDepth > 0) {
    const c = text[j];
    if (c === undefined) break;
    if (c === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (quoteChar !== null) {
      if (c === quoteChar) quoteChar = null;
      j += 1;
      continue;
    }
    if (inAngle) {
      if (c === '>') {
        inAngle = false;
        j += 1;
        continue;
      }
      if (c === '\n' || c === '\r' || c === '<') {
        failedStarts.add(start);
        return null;
      }
      j += 1;
      continue;
    }
    if (c === '<' && /^\(\s*$/u.test(text.slice(i + 1, j))) {
      inAngle = true;
      j += 1;
      continue;
    }
    if (
      (c === '"' || c === "'") &&
      isUnicodeWhitespace(prevCodePoint(text, j))
    ) {
      quoteChar = c;
      j += 1;
      continue;
    }
    if (c === '(') {
      parenDepth += 1;
      j += 1;
      continue;
    }
    if (c === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) break;
      j += 1;
      continue;
    }
    j += 1;
  }
  if (parenDepth !== 0 || text[j] !== ')') {
    failedStarts.add(start);
    return null;
  }
  return {
    end: j + 1,
    isImage,
    label: text.slice(labelStart, i),
    suffix: text.slice(i, j + 1),
    hasCode,
  };
}

function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const failedLinkStarts = new Set<number>();
  let textBuf = '';
  const flushText = () => {
    if (textBuf) {
      tokens.push({ kind: 'text', raw: textBuf });
      textBuf = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) break;
    const nextCh = text[i + 1];
    if (ch === '\\' && nextCh !== undefined && ASCII_PUNCTUATION.has(nextCh)) {
      textBuf += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      const span = scanInlineCodeSpan(text, i);
      if (span.matched) {
        flushText();
        tokens.push({ kind: 'code', raw: text.slice(i, span.end) });
      } else {
        textBuf += text.slice(i, span.end);
      }
      i = span.end;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const endComment = text.indexOf('-->', i + 4);
      if (endComment !== -1) {
        textBuf += text.slice(i, endComment + 3);
        i = endComment + 3;
        continue;
      }
    }
    if (ch === '<') {
      const autolink =
        /^<(?:[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^<>\s]+|[^<>\s@]+@[^<>\s@]+)>/u.exec(
          text.slice(i),
        );
      if (autolink) {
        textBuf += autolink[0];
        i += autolink[0].length;
        continue;
      }
    }
    if (ch === '[' || (ch === '!' && nextCh === '[')) {
      const parsedLink = tryParseInlineLink(text, i, failedLinkStarts);
      if (parsedLink) {
        if (!parsedLink.isImage && parsedLink.hasCode) {
          flushText();
          tokens.push({
            kind: 'link',
            raw: text.slice(i, parsedLink.end),
            label: parsedLink.label,
            suffix: parsedLink.suffix,
          });
        } else {
          textBuf += text.slice(i, parsedLink.end);
        }
        i = parsedLink.end;
        continue;
      }
    }
    if (ch === '*') {
      let end = i;
      while (end < text.length && text[end] === '*') {
        end += 1;
      }
      if (end - i === 2) {
        const before = prevCodePoint(text, i);
        const after = nextCodePoint(text, end);
        const leftFlanking =
          !isUnicodeWhitespace(after) &&
          (!isUnicodePunctuation(after) ||
            isUnicodeWhitespace(before) ||
            isUnicodePunctuation(before));
        const rightFlanking =
          !isUnicodeWhitespace(before) &&
          (!isUnicodePunctuation(before) ||
            isUnicodeWhitespace(after) ||
            isUnicodePunctuation(after));
        if (leftFlanking || rightFlanking) {
          flushText();
          tokens.push({
            kind: 'boldDelim',
            raw: '**',
            canOpen: leftFlanking,
            canClose: rightFlanking,
          });
        } else {
          textBuf += '**';
        }
      } else {
        textBuf += text.slice(i, end);
      }
      i = end;
      continue;
    }
    textBuf += ch;
    i += 1;
  }
  flushText();
  return tokens;
}

function wrapSingleLineBold(line: string): string {
  const core = line.trim();
  if (!core || /^\*+$/u.test(core)) return line;
  const start = line.indexOf(core);
  const leadingWs = line.slice(0, start);
  const trailingWs = line.slice(start + core.length);
  return `${leadingWs}**${core}**${trailingWs}`;
}

function wrapBoldSegment(segment: string): string {
  if (!segment) return '';
  if (!segment.includes('\n')) {
    return wrapSingleLineBold(segment);
  }
  const parts = segment.split(/(\r?\n)/u);
  let out = '';
  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx] ?? '';
    if (part === '\n' || part === '\r\n') {
      out += part;
      continue;
    }
    if (idx > 0) {
      const bq = /^\s*(?:>[ \t]?)+/u.exec(part);
      if (bq) {
        const prefix = bq[0];
        out += `${prefix}${wrapSingleLineBold(part.slice(prefix.length))}`;
        continue;
      }
    }
    out += wrapSingleLineBold(part);
  }
  return out;
}

function renderBoldInterior(
  tokens: readonly InlineToken[],
  matchedPairs: ReadonlyMap<number, number>,
  matchedClosers: ReadonlySet<number>,
  startIdx: number,
  endIdx: number,
): string {
  let out = '';
  let textSeg = '';
  const flushSeg = () => {
    if (textSeg) {
      out += wrapBoldSegment(textSeg);
      textSeg = '';
    }
  };
  for (let k = startIdx; k < endIdx; k += 1) {
    const tok = tokens[k];
    if (!tok) continue;
    if (tok.kind === 'code') {
      flushSeg();
      out += tok.raw;
    } else if (tok.kind === 'link') {
      flushSeg();
      const innerTokens = tokenizeInline(tok.label);
      const innerPairs = matchBoldDelimiters(innerTokens);
      out += `[${renderBoldInterior(innerTokens, innerPairs.openToClose, innerPairs.closers, 0, innerTokens.length)}${tok.suffix}`;
    } else if (tok.kind === 'boldDelim') {
      // Redundant inner matched `**...**` inside an already-bolded outer span
      // is absorbed into the outer bold text segment; unmatched `**` stays literal.
      if (!matchedPairs.has(k) && !matchedClosers.has(k)) {
        textSeg += tok.raw;
      }
    } else {
      textSeg += tok.raw;
    }
  }
  flushSeg();
  return out;
}

function matchBoldDelimiters(tokens: readonly InlineToken[]): {
  readonly openToClose: Map<number, number>;
  readonly closers: Set<number>;
} {
  const openToClose = new Map<number, number>();
  const closers = new Set<number>();
  const stack: number[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok?.kind !== 'boldDelim') continue;
    if (tok.canClose && stack.length > 0) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        openToClose.set(openIdx, idx);
        closers.add(idx);
      }
    } else if (tok.canOpen) {
      stack.push(idx);
    }
  }
  return { openToClose, closers };
}

function transformInlineUnit(text: string): string {
  if (!text.includes('`') || !text.includes('**')) return text;
  const tokens = tokenizeInline(text);
  const { openToClose, closers } = matchBoldDelimiters(tokens);
  let out = '';
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) break;
    const closeIdx = tok.kind === 'boldDelim' ? openToClose.get(i) : undefined;
    if (closeIdx !== undefined) {
      let containsCode = false;
      for (let k = i + 1; k < closeIdx; k += 1) {
        const inner = tokens[k];
        if (inner?.kind === 'code' || inner?.kind === 'link') {
          containsCode = true;
          break;
        }
      }
      if (containsCode) {
        out += renderBoldInterior(
          tokens,
          openToClose,
          closers,
          i + 1,
          closeIdx,
        );
        i = closeIdx + 1;
        continue;
      }
    }
    if (tok.kind === 'link') {
      out += `[${transformInlineUnit(tok.label)}${tok.suffix}`;
      i += 1;
      continue;
    }
    out += tok.raw;
    i += 1;
  }
  return out;
}

function transformTableRow(line: string): string {
  if (!line.includes('`') || !line.includes('**')) return line;
  const cells: string[] = [];
  let cellStart = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const span = scanInlineCodeSpan(line, i);
      i = span.end;
      continue;
    }
    if (ch === '|') {
      cells.push(transformInlineUnit(line.slice(cellStart, i)));
      cellStart = i + 1;
    }
    i += 1;
  }
  cells.push(transformInlineUnit(line.slice(cellStart)));
  return cells.join('|');
}

function isTableDelimiterRow(stripped: string): boolean {
  const trimmed = stripped.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const inner = trimmed.replace(/^\|/u, '').replace(/\|$/u, '');
  const cells = inner.split('|');
  return (
    cells.length > 0 && cells.every((cell) => /^:?-+:?$/u.test(cell.trim()))
  );
}

function parseOpeningFence(
  stripped: string,
): { readonly char: '`' | '~'; readonly length: number } | null {
  const trimmedStart = stripped.trimStart();
  const fenceChar = trimmedStart[0];
  if (fenceChar !== '`' && fenceChar !== '~') return null;
  let length = 0;
  while (length < trimmedStart.length && trimmedStart[length] === fenceChar) {
    length += 1;
  }
  if (length < 3) return null;
  const info = trimmedStart.slice(length);
  if (fenceChar === '`' && info.includes('`')) return null;
  return { char: fenceChar, length };
}

function isClosingFence(
  stripped: string,
  activeFence: { readonly char: '`' | '~'; readonly length: number },
): boolean {
  const trimmed = stripped.trim();
  if (trimmed.length < activeFence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== activeFence.char) return false;
  }
  return true;
}

/**
 * Splits `**...**` bold emphasis around inline code spans so Outline's
 * ProseMirror serializer preserves bold text and clean `code_inline` nodes
 * without tangling literal `**` markers inside backticks. Leaves fenced code
 * blocks (` ``` ` and `~~~`) and inline code interiors untouched.
 */
export function splitBoldAroundInlineCode(markdown: string): string {
  if (!markdown.includes('`') || !markdown.includes('**')) return markdown;

  const lines: { readonly content: string; readonly eol: string }[] = [];
  let cursor = 0;
  while (cursor < markdown.length) {
    const nl = markdown.indexOf('\n', cursor);
    if (nl === -1) {
      lines.push({ content: markdown.slice(cursor), eol: '' });
      break;
    }
    const hasCr = nl > cursor && markdown[nl - 1] === '\r';
    lines.push({
      content: markdown.slice(cursor, hasCr ? nl - 1 : nl),
      eol: hasCr ? '\r\n' : '\n',
    });
    cursor = nl + 1;
  }

  let out = '';
  let activeFence: {
    readonly char: '`' | '~';
    readonly length: number;
  } | null = null;
  let paragraphBuf = '';
  let paragraphBqDepth = 0;

  const flushParagraph = () => {
    if (!paragraphBuf) return;
    const trailingEolMatch = /(\r?\n)$/u.exec(paragraphBuf);
    if (trailingEolMatch) {
      const body = paragraphBuf.slice(0, -trailingEolMatch[0].length);
      out += transformInlineUnit(body) + trailingEolMatch[0];
    } else {
      out += transformInlineUnit(paragraphBuf);
    }
    paragraphBuf = '';
  };

  for (const { content, eol } of lines) {
    const bqMatch = /^(?: {0,3}>[ \t]?)*/u.exec(content);
    const bqPrefix = bqMatch?.[0] ?? '';
    const bqDepth = (bqPrefix.match(/>/gu) ?? []).length;
    const stripped = content.slice(bqPrefix.length);

    if (activeFence !== null) {
      out += content + eol;
      if (isClosingFence(stripped, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const openedFence = parseOpeningFence(stripped);
    if (openedFence) {
      flushParagraph();
      activeFence = openedFence;
      out += content + eol;
      continue;
    }

    if (/^\s*$/u.test(stripped)) {
      flushParagraph();
      out += content + eol;
      continue;
    }

    if (
      /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(
        stripped,
      ) ||
      isTableDelimiterRow(stripped)
    ) {
      flushParagraph();
      out += content + eol;
      continue;
    }

    if (/^ {0,3}#{1,6}(?:\s|$)/u.test(stripped)) {
      flushParagraph();
      out += transformInlineUnit(content) + eol;
      continue;
    }

    if (stripped.trimStart().startsWith('|')) {
      flushParagraph();
      out += transformTableRow(content) + eol;
      continue;
    }

    const isListStart = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/u.test(stripped);
    const isAlertStart =
      /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/u.test(stripped);
    if (
      paragraphBuf &&
      (isListStart || isAlertStart || bqDepth !== paragraphBqDepth)
    ) {
      flushParagraph();
    }

    if (!paragraphBuf) {
      paragraphBqDepth = bqDepth;
    }
    paragraphBuf += content + eol;
  }

  flushParagraph();
  return out;
}

function normalizeTitleForComparison(value: string): string {
  return value.replace(/`/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function stripDuplicateTitleHeading(
  markdown: string,
  title: string | undefined,
): string {
  const trimmed = markdown.trim();
  if (!title?.trim()) return trimmed;
  const match = /^#\s+([^\r\n]+)(?:\r?\n)*/u.exec(trimmed);
  if (!match?.[1]) return trimmed;
  if (
    normalizeTitleForComparison(match[1]) !== normalizeTitleForComparison(title)
  ) {
    return trimmed;
  }
  return trimmed.slice(match[0].length).trim();
}

function buildProseBody(
  summary: string,
  markdownPaths: readonly string[],
  title: string | undefined,
): string {
  const blocks: string[] = [];
  const trimmedSummary = splitBoldAroundInlineCode(
    stripDuplicateTitleHeading(summary, title),
  );
  if (trimmedSummary) {
    blocks.push(trimmedSummary);
  }
  for (const mdPath of markdownPaths) {
    const cleaned = splitBoldAroundInlineCode(
      stripDuplicateTitleHeading(fs.readFileSync(mdPath, 'utf8'), title),
    );
    if (cleaned && !blocks.includes(cleaned)) {
      blocks.push(cleaned);
    }
  }
  return blocks.join('\n\n');
}

const UUID_PATTERN =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu;

export interface OutlineAdapterDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly transport: ArtifactTransport;
  readonly readSecret?: (name: string) => string | undefined;
  readonly watchDoc?: (
    watchKey: string,
  ) => Promise<{ ok: boolean; error?: string }>;
}

export interface OutlinePublishOptions {
  readonly title?: string;
  readonly doc?: string;
  readonly replace?: boolean;
  readonly forceReplace?: boolean;
  readonly summary?: string;
  readonly summaryFile?: string;
  readonly collection?: string;
  readonly viewer?: string;
  readonly watch?: boolean;
  readonly noWatch?: boolean;
  readonly files: readonly string[];
}

export interface OutlinePublishResult {
  readonly ok: true;
  readonly url: string;
  readonly docId: string;
  readonly uri: string;
  readonly artifact?: ArtifactSummary;
  readonly watchWarning?: string;
}

export async function resolveOutlineApiKey(
  env: NodeJS.ProcessEnv,
  readSecret?: (name: string) => string | undefined,
): Promise<string> {
  const fromEnv = env['OUTLINE_AGENT_API_KEY']?.trim();
  if (fromEnv) return fromEnv;
  if (!env['LCARS_RUN_ID']) {
    if (readSecret) {
      const fromFn = readSecret('OUTLINE_AGENT_API_KEY')?.trim();
      if (fromFn) return fromFn;
    } else {
      const res = await runProgram(
        'secrets',
        ['get', 'OUTLINE_AGENT_API_KEY'],
        10_000,
      );
      if (res.status === 0 && res.stdout.trim()) {
        return res.stdout.trim();
      }
    }
  }
  throw new Error(
    'OUTLINE_AGENT_API_KEY is required (set in env or configure `secrets get OUTLINE_AGENT_API_KEY` on workstations)',
  );
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath: string): { bytes: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  return {
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function outlineOrigin(env: NodeJS.ProcessEnv): string {
  return (env['OUTLINE_URL'] ?? DEFAULT_OUTLINE_ORIGIN).replace(/\/+$/u, '');
}

function viewerBaseUrl(env: NodeJS.ProcessEnv): string {
  return env['OUTLINE_SHARE_VIEWER_URL'] ?? DEFAULT_VIEWER_URL;
}

async function outlineApi<T>(
  origin: string,
  key: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<T> {
  const res = await fetchImpl(`${origin}/api/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const rawBody = await res.text();
  let payload: { data?: T; message?: string } | undefined;
  try {
    payload = JSON.parse(rawBody) as { data?: T; message?: string };
  } catch {
    payload = undefined;
  }
  if (!res.ok || payload?.data === undefined) {
    const detail = payload?.message ?? rawBody.slice(0, 200).trim();
    throw new Error(
      `Outline ${method} failed: HTTP ${res.status} ${detail}`.trim(),
    );
  }
  return payload.data;
}

async function uploadAttachment(
  origin: string,
  key: string,
  filePath: string,
  fetchImpl: typeof fetch,
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
}> {
  const name = path.basename(filePath);
  const ext = fileExtension(name);
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const { bytes, sha256 } = sha256File(filePath);

  const created = await outlineApi<{
    uploadUrl: string;
    form?: Record<string, string>;
    attachment: { id: string };
  }>(
    origin,
    key,
    'attachments.create',
    { name, contentType: mimeType, size: bytes },
    fetchImpl,
  );

  const formData = new FormData();
  for (const [k, v] of Object.entries(created.form ?? {})) {
    formData.append(k, v);
  }
  const fileBytes = fs.readFileSync(filePath);
  formData.append('file', new Blob([fileBytes], { type: mimeType }), name);

  const uploadTarget = new URL(created.uploadUrl, `${origin}/`).toString();
  const uploadRes = await fetchImpl(uploadTarget, {
    method: 'POST',
    body: formData,
  });
  if (!uploadRes.ok) {
    throw new Error(`Upload of ${name} failed: HTTP ${uploadRes.status}`);
  }
  return { id: created.attachment.id, name, mimeType, bytes, sha256 };
}

interface OutlineDocInfo {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly url?: string;
  readonly revision?: number;
}

/** The UUID a document address carries, which needs no API lookup. */
export function outlineDocumentUuid(value: string): string | undefined {
  return UUID_PATTERN.exec(documentSegment(value))?.[1].toLowerCase();
}

/** Only the document segment: a query such as `?commentId=<uuid>` is not it. */
function documentSegment(value: string): string {
  let path = value.trim();
  try {
    path = new URL(value).pathname;
  } catch {
    // Not a URL: a UUID, slug or bare path.
  }
  return path.replace(/\/+$/u, '').split('/').at(-1) ?? path;
}

export async function resolveOutlineDocId(
  origin: string,
  key: string,
  value: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const uuid = outlineDocumentUuid(value);
  if (uuid) return uuid;
  const slug = documentSegment(value);
  const info = await outlineApi<OutlineDocInfo>(
    origin,
    key,
    'documents.info',
    { id: slug },
    fetchImpl,
  );
  return info.id;
}

function buildFileLines(
  origin: string,
  viewerUrl: string,
  docId: string,
  viewerSlug: string | undefined,
  uploads: readonly {
    id: string;
    name: string;
    mimeType: string;
    bytes: number;
    sha256: string;
  }[],
): { markdown: string; entries: ArtifactFileEntry[] } {
  const lines: string[] = [];
  const entries: ArtifactFileEntry[] = [];
  for (const u of uploads) {
    const ext = fileExtension(u.name);
    const downloadUrl = `${origin}/api/attachments.redirect?id=${encodeURIComponent(u.id)}`;
    let itemViewerUrl: string | undefined;
    if (IMAGE_EXTS.has(ext) && !viewerSlug) {
      // A paragraph of its own, not part of the list item before or after it.
      if (lines.length > 0) lines.push('');
      lines.push(`![${u.name}](${downloadUrl})`, '');
    }
    if (VIEWABLE_EXTS.has(ext) || viewerSlug) {
      const params = new URLSearchParams({
        doc: docId,
        att: u.id,
        name: u.name,
      });
      if (viewerSlug) params.set('viewer', viewerSlug);
      itemViewerUrl = `${viewerUrl}?${params.toString()}`;
      lines.push(
        `- [${u.name}](${itemViewerUrl}) ([download](${downloadUrl}))`,
      );
    } else {
      lines.push(`- [${u.name}](${downloadUrl})`);
    }
    if (entries.length < MAX_ARTIFACT_FILES) {
      entries.push({
        name: u.name,
        attachmentId: u.id,
        mimeType: u.mimeType,
        bytes: u.bytes,
        sha256: u.sha256,
        ...(viewerSlug ? { viewer: viewerSlug } : {}),
        ...(itemViewerUrl ? { viewerUrl: itemViewerUrl } : {}),
        downloadUrl,
      });
    }
  }
  return { markdown: lines.join('\n'), entries };
}

/** The one record for `uri`, whoever wrote it last (§5.2). */
async function findExistingArtifactByUri(
  transport: ArtifactTransport,
  uri: string,
): Promise<ArtifactRecord | undefined> {
  const found = await transport.get(artifactRecordId(uri), uri);
  return found.ok && found.artifact ? found.artifact : undefined;
}

export async function publishOutline(
  options: OutlinePublishOptions,
  deps: OutlineAdapterDeps,
): Promise<OutlinePublishResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = outlineOrigin(deps.env);
  const viewerUrl = viewerBaseUrl(deps.env);
  const key = await resolveOutlineApiKey(deps.env, deps.readSecret);

  let summary = options.summary ?? '';
  if (options.summaryFile) {
    summary = fs.readFileSync(options.summaryFile, 'utf8');
  }

  for (const filePath of options.files) {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`File not found: ${filePath}`);
    }
  }

  // Markdown files always render inline as native Outline prose, never as raw
  // downloadable file attachments (even when --summary/--summary-file or other
  // attachments accompany them).
  const markdownPaths: string[] = [];
  const attachPaths: string[] = [];
  for (const filePath of options.files) {
    if (MARKDOWN_EXTS.has(fileExtension(filePath))) {
      markdownPaths.push(filePath);
    } else {
      attachPaths.push(filePath);
    }
  }

  let doc: OutlineDocInfo;
  let uploaded: {
    id: string;
    name: string;
    mimeType: string;
    bytes: number;
    sha256: string;
  }[] = [];
  let fileEntries: ArtifactFileEntry[];
  let totalFiles: number;
  let didWrite = true;
  let priorRecord: ArtifactRecord | undefined;

  if (options.doc) {
    const docId = await resolveOutlineDocId(
      origin,
      key,
      options.doc,
      fetchImpl,
    );
    const uri = `lcars://artifact/outline/${docId}`;
    priorRecord = await findExistingArtifactByUri(deps.transport, uri);

    let currentTitle: string | undefined;
    if (options.replace && !options.forceReplace) {
      const current = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
      currentTitle = current.title;
      if (priorRecord?.remoteRevision === undefined) {
        throw new Error(
          `Refusing --replace on ${docId}: no agent revision recorded or readable. Run \`lcars artifact feedback ${uri}\` to inspect human edits, then retry with --force-replace.`,
        );
      }
      const currentSha = sha256Text(current.text ?? '');
      if (
        current.revision !== undefined &&
        String(current.revision) !== String(priorRecord.remoteRevision) &&
        priorRecord.contentSha256 !== undefined &&
        currentSha !== priorRecord.contentSha256
      ) {
        throw new Error(
          `Human edit conflict on ${docId}: remote revision is ${current.revision} (last agent revision ${priorRecord.remoteRevision}). Run \`lcars artifact feedback ${uri}\` to reconcile before using --force-replace.`,
        );
      }
    }

    const trimmedTitle = options.title?.trim();
    if (
      !trimmedTitle &&
      currentTitle === undefined &&
      (markdownPaths.length > 0 || Boolean(summary.trim()))
    ) {
      const current = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
      currentTitle = current.title;
    }
    const proseBody = buildProseBody(
      summary,
      markdownPaths,
      trimmedTitle || currentTitle,
    );

    uploaded = [];
    for (const filePath of attachPaths) {
      uploaded.push(await uploadAttachment(origin, key, filePath, fetchImpl));
    }
    const built = buildFileLines(
      origin,
      viewerUrl,
      docId,
      options.viewer,
      uploaded,
    );
    if (options.replace) {
      fileEntries = built.entries;
      totalFiles = uploaded.length;
    } else {
      const existingFiles = priorRecord?.files ?? [];
      fileEntries = [...existingFiles, ...built.entries].slice(0, 32);
      totalFiles =
        (priorRecord?.totalFiles ?? existingFiles.length) + uploaded.length;
    }
    const parts = [proseBody, built.markdown.trim()].filter(Boolean);
    didWrite = parts.length > 0;
    if (parts.length > 0 || trimmedTitle) {
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.update',
        {
          id: docId,
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(parts.length > 0
            ? { text: parts.join('\n\n'), append: !options.replace }
            : {}),
        },
        fetchImpl,
      );
    } else {
      didWrite = false;
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
    }
  } else {
    if (!options.title?.trim()) {
      throw new Error(
        'Either --title or --doc is required for outline publish',
      );
    }
    const collectionName = options.collection ?? DEFAULT_COLLECTION;
    const collections = await outlineApi<{ id: string; name: string }[]>(
      origin,
      key,
      'collections.list',
      { limit: 100 },
      fetchImpl,
    );
    const col = collections.find((c) => c.name === collectionName);
    if (!col) {
      throw new Error(`Outline collection "${collectionName}" not found`);
    }
    const trimmedTitle = options.title.trim();
    const proseBody = buildProseBody(summary, markdownPaths, trimmedTitle);
    for (const filePath of attachPaths) {
      uploaded.push(await uploadAttachment(origin, key, filePath, fetchImpl));
    }
    doc = await outlineApi<OutlineDocInfo>(
      origin,
      key,
      'documents.create',
      {
        title: trimmedTitle,
        text: proseBody || trimmedTitle,
        collectionId: col.id,
        publish: true,
      },
      fetchImpl,
    );
    const built = buildFileLines(
      origin,
      viewerUrl,
      doc.id,
      options.viewer,
      uploaded,
    );
    fileEntries = built.entries;
    totalFiles = uploaded.length;
    if (built.markdown.trim()) {
      const parts = [proseBody, built.markdown.trim()].filter(Boolean);
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.update',
        { id: doc.id, text: parts.join('\n\n') },
        fetchImpl,
      );
    }
  }

  const docUrl = new URL(
    (doc.url ?? `/doc/${doc.id}`).replace(/^\/+/u, ''),
    `${origin}/`,
  ).toString();
  const uri = `lcars://artifact/outline/${doc.id}`;
  const watchKey = `outline:doc:${doc.id}`;
  const contentSha256 = sha256Text(doc.text ?? '');

  const effectiveContentSha256 = didWrite
    ? contentSha256
    : priorRecord?.contentSha256;
  const effectiveRemoteRevision = didWrite
    ? doc.revision
    : priorRecord?.remoteRevision;

  let artifact: ArtifactSummary | undefined;
  let watchWarning: string | undefined;

  if (deps.transport.mode !== 'none') {
    const upserted = await deps.transport.upsert({
      uri,
      provider: 'outline',
      ...(options.viewer ? { viewer: options.viewer } : {}),
      externalId: doc.id,
      title: doc.title || options.title || doc.id,
      ...(effectiveContentSha256 !== undefined
        ? { contentSha256: effectiveContentSha256 }
        : {}),
      ...(effectiveRemoteRevision !== undefined
        ? { remoteRevision: effectiveRemoteRevision }
        : {}),
      viewerUrl: docUrl,
      watchKey,
      totalFiles,
      files: fileEntries,
      source: 'cli',
      ...(options.noWatch
        ? { watch: false }
        : options.watch
          ? { watch: true }
          : {}),
    });
    if (upserted.ok) {
      artifact = upserted.artifact;
      const isJobOccurrence = Boolean(artifact.jobOccurrence);
      const shouldWatch = options.noWatch
        ? false
        : options.watch
          ? true
          : !isJobOccurrence;
      if (shouldWatch) {
        if (!upserted.canWatch) {
          watchWarning =
            'This run cannot be woken by LCARS events; artifact was published without a watch.';
        } else if (deps.watchDoc) {
          // The record keeps its first key, and the Console moved that one.
          const watched = await deps.watchDoc(artifact.watchKey ?? watchKey);
          if (!watched.ok) {
            watchWarning = `Artifact published, but watch registration failed: ${watched.error ?? 'unknown error'}`;
          }
        }
      }
    } else {
      watchWarning = `Artifact published to Outline, but LCARS pointer registration failed: ${upserted.error}`;
    }
  }

  return {
    ok: true,
    url: docUrl,
    docId: doc.id,
    uri,
    ...(artifact ? { artifact } : {}),
    ...(watchWarning ? { watchWarning } : {}),
  };
}

export async function fetchOutlineFeedback(
  target: string,
  options: { readonly since?: string },
  deps: OutlineAdapterDeps,
): Promise<ArtifactFeedbackEnvelope> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = outlineOrigin(deps.env);
  const key = await resolveOutlineApiKey(deps.env, deps.readSecret);

  const docId = await resolveOutlineDocId(origin, key, target, fetchImpl);
  const uri = `lcars://artifact/outline/${docId}`;
  const doc = await outlineApi<OutlineDocInfo>(
    origin,
    key,
    'documents.info',
    { id: docId },
    fetchImpl,
  );

  const comments: OutlineCommentRecord[] = [];
  let offset = 0;
  const limit = 100;
  for (;;) {
    const page = await outlineApi<OutlineCommentRecord[]>(
      origin,
      key,
      'comments.list',
      { documentId: docId, limit, offset },
      fetchImpl,
    );
    if (!Array.isArray(page) || page.length === 0) break;
    comments.push(...page);
    if (page.length < limit) break;
    offset += page.length;
  }

  const prior = await findExistingArtifactByUri(deps.transport, uri);

  return reconstructOutlineFeedback({
    uri,
    ...(prior?.viewer ? { viewer: prior.viewer } : {}),
    comments,
    remoteRevision: doc.revision ?? null,
    ...(prior?.remoteRevision !== undefined
      ? { localRemoteRevision: prior.remoteRevision }
      : {}),
    ...(prior?.contentSha256 !== undefined
      ? { localContentSha256: prior.contentSha256 }
      : {}),
    remoteContentSha256: sha256Text(doc.text ?? ''),
    ...(options.since ? { since: options.since } : {}),
  });
}
