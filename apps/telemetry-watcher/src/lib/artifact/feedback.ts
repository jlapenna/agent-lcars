export interface ArtifactFeedbackAnchor {
  readonly version: 1;
  readonly kind: string;
  readonly label: string;
  readonly details?: Record<string, unknown>;
}

export interface ArtifactFeedbackMessage {
  readonly id: string;
  readonly author: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly body: string;
}

export interface ArtifactFeedbackThread {
  readonly id: string;
  readonly resolved: boolean;
  readonly file: string | null;
  readonly attachmentId: string | null;
  readonly quote: string | null;
  readonly anchor: ArtifactFeedbackAnchor | null;
  readonly messages: readonly ArtifactFeedbackMessage[];
}

export interface ArtifactFeedbackEnvelope {
  readonly version: 1;
  readonly uri: string;
  readonly provider: string;
  readonly viewer?: string;
  readonly remoteRevision?: number | string | null;
  readonly conflictWithLocal?: boolean;
  readonly cursor: string;
  readonly threads: readonly ArtifactFeedbackThread[];
}

export interface OutlineProseMirrorNode {
  readonly type?: string;
  readonly text?: string;
  readonly marks?: readonly { readonly type?: string }[];
  readonly content?: readonly OutlineProseMirrorNode[];
}

export interface OutlineCommentRecord {
  readonly id: string;
  readonly parentCommentId?: string | null;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly resolvedAt?: string | null;
  readonly createdBy?: { readonly name?: string; readonly id?: string };
  readonly data?: OutlineProseMirrorNode;
  readonly anchorText?: string | null;
}

const ANCHOR_PREFIX = 'lcars-anchor:';
const ANCHOR_KIND_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/u;
const ATTACHMENT_HEADER_PATTERN =
  /^📎\s*(\S+(?:\s+\S+)*?)\s+\(attachment\s+([0-9a-f-]{36})\)(.*)$/u;

export function proseMirrorText(
  node: OutlineProseMirrorNode | undefined,
): string {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  const parts = (node.content ?? []).map(proseMirrorText);
  return parts.join(node.type === 'doc' ? '\n' : '');
}

export function parseOutlineAnchor(
  docNode: OutlineProseMirrorNode | undefined,
  headLine: string,
): {
  readonly file: string | null;
  readonly attachmentId: string | null;
  readonly anchor: ArtifactFeedbackAnchor | null;
} {
  const headerMatch = ATTACHMENT_HEADER_PATTERN.exec(headLine.trim());
  const file = headerMatch ? headerMatch[1].trim() : null;
  const attachmentId = headerMatch ? headerMatch[2] : null;
  const trailing = headerMatch ? headerMatch[3] : '';

  const firstPara = docNode?.content?.[0];
  if (firstPara && Array.isArray(firstPara.content)) {
    for (const child of firstPara.content) {
      if (
        child?.type === 'text' &&
        typeof child.text === 'string' &&
        child.text.startsWith(ANCHOR_PREFIX) &&
        Array.isArray(child.marks) &&
        child.marks.some(
          (mark: { readonly type?: string }) => mark?.type === 'code_inline',
        )
      ) {
        try {
          const rawJson = child.text.slice(ANCHOR_PREFIX.length);
          if (Buffer.byteLength(rawJson, 'utf8') > 8192) break;
          const parsed = JSON.parse(rawJson) as Record<string, unknown>;
          if (
            parsed &&
            parsed['version'] === 1 &&
            typeof parsed['kind'] === 'string' &&
            ANCHOR_KIND_PATTERN.test(parsed['kind']) &&
            typeof parsed['label'] === 'string' &&
            parsed['label'].length >= 1 &&
            parsed['label'].length <= 256
          ) {
            const details =
              parsed['details'] !== undefined &&
              typeof parsed['details'] === 'object' &&
              parsed['details'] !== null &&
              !Array.isArray(parsed['details'])
                ? (parsed['details'] as Record<string, unknown>)
                : undefined;
            return {
              file,
              attachmentId,
              anchor: {
                version: 1,
                kind: parsed['kind'],
                label: parsed['label'],
                ...(details === undefined ? {} : { details }),
              },
            };
          }
        } catch {
          // fall through to legacy parsing
        }
      }
    }
  }

  const legacyLabel = trailing
    .replace(/^\s*·\s*/u, '')
    .replace(/`lcars-anchor:[^`]*`/u, '')
    .trim();
  return {
    file,
    attachmentId,
    anchor: legacyLabel
      ? { version: 1, kind: 'legacy', label: legacyLabel.slice(0, 256) }
      : null,
  };
}

function commentCursor(c: OutlineCommentRecord): string {
  const ts =
    [c.updatedAt, c.resolvedAt ?? undefined, c.createdAt]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .sort()
      .at(-1) ?? c.createdAt;
  return `${ts}|${c.id}`;
}

export function reconstructOutlineFeedback(params: {
  readonly uri: string;
  readonly viewer?: string;
  readonly comments: readonly OutlineCommentRecord[];
  readonly remoteRevision?: number | string | null;
  readonly localRemoteRevision?: number | string;
  readonly localContentSha256?: string;
  readonly remoteContentSha256?: string;
  readonly since?: string;
}): ArtifactFeedbackEnvelope {
  const roots = new Map<string, OutlineCommentRecord>();
  const children = new Map<string, OutlineCommentRecord[]>();

  for (const comment of params.comments) {
    if (comment.parentCommentId) {
      const list = children.get(comment.parentCommentId) ?? [];
      list.push(comment);
      children.set(comment.parentCommentId, list);
    } else {
      roots.set(comment.id, comment);
    }
  }

  const allThreads: {
    readonly thread: ArtifactFeedbackThread;
    readonly maxCursor: string;
    readonly createdAt: string;
  }[] = [];

  for (const root of roots.values()) {
    const rawLines = proseMirrorText(root.data).split('\n');
    const headLine = rawLines[0] ?? '';
    const { file, attachmentId, anchor } = parseOutlineAnchor(
      root.data,
      headLine,
    );
    const rootBody =
      attachmentId !== null
        ? rawLines.slice(1).join('\n').trim()
        : rawLines.join('\n').trim();

    const replies = (children.get(root.id) ?? []).sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );

    const messages: ArtifactFeedbackMessage[] = [
      {
        id: root.id,
        author: root.createdBy?.name ?? root.createdBy?.id ?? 'unknown',
        createdAt: root.createdAt,
        ...(root.updatedAt ? { updatedAt: root.updatedAt } : {}),
        body: rootBody,
      },
      ...replies.map((reply) => ({
        id: reply.id,
        author: reply.createdBy?.name ?? reply.createdBy?.id ?? 'unknown',
        createdAt: reply.createdAt,
        ...(reply.updatedAt ? { updatedAt: reply.updatedAt } : {}),
        body: proseMirrorText(reply.data).trim(),
      })),
    ];

    const cursors = [root, ...replies].map(commentCursor).sort();
    const maxCursor = cursors.at(-1) ?? commentCursor(root);

    allThreads.push({
      thread: {
        id: root.id,
        resolved: Boolean(root.resolvedAt),
        file,
        attachmentId,
        quote: root.anchorText ?? null,
        anchor,
        messages,
      },
      maxCursor,
      createdAt: root.createdAt,
    });
  }

  allThreads.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      a.thread.id.localeCompare(b.thread.id),
  );

  const since = params.since;
  const filtered = since
    ? allThreads.filter((item) => item.maxCursor > since)
    : allThreads;

  const overallCursor =
    allThreads
      .map((item) => item.maxCursor)
      .sort()
      .at(-1) ?? '';

  const conflictWithLocal =
    params.localRemoteRevision !== undefined &&
    params.remoteRevision !== undefined &&
    params.remoteRevision !== null &&
    String(params.remoteRevision) !== String(params.localRemoteRevision) &&
    params.localContentSha256 !== undefined &&
    params.remoteContentSha256 !== undefined &&
    params.localContentSha256 !== params.remoteContentSha256;

  return {
    version: 1,
    uri: params.uri,
    provider: 'outline',
    ...(params.viewer ? { viewer: params.viewer } : {}),
    ...(params.remoteRevision !== undefined
      ? { remoteRevision: params.remoteRevision }
      : {}),
    conflictWithLocal,
    cursor: overallCursor,
    threads: filtered.map((item) => item.thread),
  };
}
