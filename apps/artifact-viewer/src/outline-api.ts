export interface ProseMirrorNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: ProseMirrorNode[];
}

export interface OutlineComment {
  id: string;
  data: ProseMirrorNode;
  parentCommentId?: string | null;
  createdAt?: string;
  createdBy?: { name?: string } | null;
  resolvedAt?: string | null;
}

export interface OutlineDocument {
  id: string;
  title: string;
  url: string;
  data: ProseMirrorNode;
}

export class OutlineError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'OutlineError';
  }
}

function csrfToken(): string {
  const match = document.cookie.match(
    /(?:^|; )(?:__Host-csrfToken|csrfToken)=([^;]+)/,
  );
  return match ? decodeURIComponent(match[1]) : '';
}

/** Outline's API as the signed-in reader: same origin, session cookie, CSRF. */
async function call<T>(
  method: string,
  body: object,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(`/api/${method}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrfToken(),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    data?: T;
    message?: string;
  };
  if (!response.ok) {
    throw new OutlineError(
      `${method}: ${payload.message ?? response.status}`,
      response.status,
    );
  }
  return payload.data as T;
}

export const outline = {
  me: async () =>
    (await call<{ user: { name: string } }>('auth.info', {})).user,
  /** Version 3, as Outline's own app asks: content as nodes, not Markdown. */
  document: async (id: string) =>
    (
      await call<{ document: OutlineDocument }>(
        'documents.info',
        { id },
        { 'x-api-version': '3' },
      )
    ).document,
  createComment: (documentId: string, text: string, parentCommentId?: string) =>
    call('comments.create', { documentId, text, parentCommentId }),
  setResolved: (id: string, resolved: boolean) =>
    call(resolved ? 'comments.resolve' : 'comments.unresolve', { id }),
  async comments(documentId: string): Promise<OutlineComment[]> {
    const limit = 100;
    const all: OutlineComment[] = [];
    for (;;) {
      const page = await call<OutlineComment[]>('comments.list', {
        documentId,
        limit,
        offset: all.length,
      });
      all.push(...page);
      if (page.length < limit) return all;
    }
  },
};

/** One attachment. Each body is read once however often a renderer asks. */
export class AttachmentFile {
  readonly src: string;
  #text?: Promise<string>;
  #bytes?: Promise<ArrayBuffer>;

  constructor(
    readonly id: string,
    readonly name: string,
    readonly ext: string,
  ) {
    this.src = `/api/attachments.redirect?id=${encodeURIComponent(id)}`;
  }

  text(): Promise<string> {
    return (this.#text ??= this.#read().then((response) => response.text()));
  }

  bytes(): Promise<ArrayBuffer> {
    return (this.#bytes ??= this.#read().then((response) =>
      response.arrayBuffer(),
    ));
  }

  async #read(): Promise<Response> {
    const response = await fetch(this.src);
    if (!response.ok) {
      throw new Error(`Outline did not return this file (${response.status}).`);
    }
    return response;
  }
}
