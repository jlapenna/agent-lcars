import type { OutlineComment } from './outline-api';
import { oneLine } from './params';

/** Pinned-comment wire format (docs/artifacts.md §6.3). */
const ANCHOR_PREFIX = 'lcars-anchor:';
const MAX_LABEL = 240;

export interface Anchor {
  version: 1;
  kind: string;
  label: string;
  details?: Record<string, unknown>;
}

export interface ProseMirrorNode {
  type: string;
  text?: string;
  marks?: { type: string }[];
  content?: ProseMirrorNode[];
}

export interface Thread {
  root: OutlineComment;
  anchor: Anchor | null;
  replies: OutlineComment[];
}

export function makeAnchor(
  kind: string,
  label: string,
  details: Record<string, unknown>,
): Anchor {
  const clean = oneLine(label).slice(0, MAX_LABEL);
  return { version: 1, kind, label: clean, details };
}

export function plainText(node: ProseMirrorNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  return (node.content ?? [])
    .map(plainText)
    .join(node.type === 'doc' ? '\n' : '');
}

/**
 * Also `&` (entities), `:` (bare links, emoji names), `$` (math) and `=`
 * (highlights), which Outline turns into something other than the text.
 */
const escapeMarkdown = (text: string) =>
  text.replace(/[\\`*_{}[\]()#+!<>~|&:$=]/g, '\\$&');

/**
 * A comment's first line: the file, its attachment key, then the label. The
 * first key counts. `lcars artifact feedback` reads it with this same pattern
 * (apps/telemetry-watcher/src/lib/artifact/feedback.ts).
 */
const HEADER =
  /^📎\s*(\S+(?:\s+\S+)*?)\s+\(attachment\s+([0-9a-f-]{36})\)(.*)$/u;

function readHeader(data: ProseMirrorNode) {
  const match = HEADER.exec(plainText(data).split('\n')[0].trim());
  return match && { attachmentId: match[2], rest: match[3] };
}

/** The link supplies the name, so it must not carry a key of its own. */
const withoutKeys = (name: string) =>
  name.replace(/\((attachment\s+[0-9a-f-]{36})\)/gu, '[$1]');

export function commentMarkdown(
  file: { id: string; name: string },
  anchor: Anchor | null,
  body: string,
): string {
  const head = `📎 ${escapeMarkdown(withoutKeys(file.name))} (attachment ${file.id})`;
  if (!anchor) return `${head}\n\n${body}`;
  // A backtick would end the inline-code token early; JSON can spell it out.
  const token = JSON.stringify(anchor).replaceAll('`', '\\u0060');
  return `${head} · ${escapeMarkdown(anchor.label)} \`${ANCHOR_PREFIX}${token}\`\n\n${body}`;
}

function parseAnchorToken(node: ProseMirrorNode): Anchor | null {
  if (
    node.type !== 'text' ||
    !node.text?.startsWith(ANCHOR_PREFIX) ||
    !node.marks?.some((mark) => mark.type === 'code_inline')
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(node.text.slice(ANCHOR_PREFIX.length)) as Anchor;
    return parsed?.version === 1 &&
      typeof parsed.kind === 'string' &&
      typeof parsed.label === 'string'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function extractAnchor(data: ProseMirrorNode): Anchor | null {
  for (const child of data.content?.[0]?.content ?? []) {
    const anchor = parseAnchorToken(child);
    if (anchor) return anchor;
  }
  const label = (readHeader(data)?.rest ?? '')
    .replace(/^\s*·\s*/u, '')
    .replace(/lcars-anchor:.*$/, '')
    .trim();
  return label ? { version: 1, kind: 'legacy', label } : null;
}

const byCreation = (a: OutlineComment, b: OutlineComment) =>
  (a.createdAt ?? '').localeCompare(b.createdAt ?? '');

/** The threads on one attachment, oldest first, with their replies joined. */
export function threadsFor(
  attachmentId: string,
  comments: OutlineComment[],
): Thread[] {
  const replies = Map.groupBy(
    comments.filter((comment) => comment.parentCommentId),
    (comment) => comment.parentCommentId,
  );
  return comments
    .filter(
      (comment) =>
        !comment.parentCommentId &&
        readHeader(comment.data)?.attachmentId === attachmentId,
    )
    .sort(byCreation)
    .map((root) => ({
      root,
      anchor: extractAnchor(root.data),
      replies: (replies.get(root.id) ?? []).sort(byCreation),
    }));
}

/** A thread's own words, without the line that names the file and place. */
export function rootBody(comment: OutlineComment): string {
  return plainText(comment.data).split('\n').slice(1).join('\n').trim();
}
