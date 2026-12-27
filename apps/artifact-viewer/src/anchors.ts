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

/** `:` and `$` too: Outline turns bare links, emoji names and math into markup. */
const escapeMarkdown = (text: string) =>
  text.replace(/[\\`*_{}[\]()#+!<>~|:$]/g, '\\$&');

/** Names the attachment in a comment's first line; how threads are found. */
const attachmentKey = (attachmentId: string) => `(attachment ${attachmentId})`;

export function commentMarkdown(
  file: { id: string; name: string },
  anchor: Anchor | null,
  body: string,
): string {
  const head = `📎 ${escapeMarkdown(file.name)} ${attachmentKey(file.id)}`;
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

function extractAnchor(
  data: ProseMirrorNode,
  attachmentId: string,
): Anchor | null {
  for (const child of data.content?.[0]?.content ?? []) {
    const anchor = parseAnchorToken(child);
    if (anchor) return anchor;
  }
  const key = attachmentKey(attachmentId);
  const [head = ''] = plainText(data).split('\n');
  const label = head
    .slice(head.indexOf(key) + key.length)
    .replace(/^ · /, '')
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
  const key = attachmentKey(attachmentId);
  const replies = Map.groupBy(
    comments.filter((comment) => comment.parentCommentId),
    (comment) => comment.parentCommentId,
  );
  return comments
    .filter(
      (comment) =>
        !comment.parentCommentId &&
        plainText(comment.data).split('\n')[0].includes(key),
    )
    .sort(byCreation)
    .map((root) => ({
      root,
      anchor: extractAnchor(root.data, attachmentId),
      replies: (replies.get(root.id) ?? []).sort(byCreation),
    }));
}

/** A thread's own words, without the line that names the file and place. */
export function rootBody(comment: OutlineComment): string {
  return plainText(comment.data).split('\n').slice(1).join('\n').trim();
}
