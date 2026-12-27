import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type BrowserContext,
  type Request,
  test as base,
} from '@playwright/test';

const APP = path.resolve(__dirname, '..');
export const OUTLINE = 'https://outline.lan.jlapenna.net';
const SHARE = 'https://share.lan.jlapenna.net';
export const DOC = 'aaaaaaaa-0000-4000-8000-000000000001';
export const ATT = 'bbbbbbbb-0000-4000-8000-000000000002';

/** The policies the container sends, read from its own configuration. */
const caddyfile = readFileSync(path.join(APP, 'Caddyfile'), 'utf8');
function policy(matcher: string): string {
  const found = caddyfile.match(
    new RegExp(`header ${matcher} Content-Security-Policy "([^"]+)"`),
  );
  if (!found) throw new Error(`The Caddyfile has no policy for ${matcher}.`);
  return found[1];
}
const STEP_CSP = policy('@step');
const PAGE_CSP = policy('@page');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const typeOf = (name: string) =>
  TYPES[path.extname(name)] ?? 'application/octet-stream';

interface StubComment {
  id: string;
  data: unknown;
  parentCommentId?: string;
  resolvedAt?: string | null;
  createdAt: string;
  createdBy: { name: string };
}

/** Enough of Outline's Markdown reading for the text the viewer sends. */
function toProseMirror(markdown: string) {
  return {
    type: 'doc',
    content: markdown.split('\n\n').map((paragraph) => ({
      type: 'paragraph',
      content: paragraph
        .split(/(`[^`]*`)/)
        .filter(Boolean)
        .map((part) =>
          part.startsWith('`')
            ? {
                type: 'text',
                text: part.slice(1, -1),
                marks: [{ type: 'code_inline' }],
              }
            : { type: 'text', text: part.replace(/\\(.)/g, '$1') },
        ),
    })),
  };
}

export class OutlineStub {
  /** Every API method the page called, in order. */
  readonly calls: { method: string; body: Record<string, unknown> }[] = [];
  readonly comments: StubComment[] = [];
  /** Requests that left the two hosts this page may use. */
  readonly strays: string[] = [];
  signedIn = true;
  /** Where the document's one link leads. */
  documentLink = `${SHARE}/share-viewer/?doc=${DOC}&att=${ATT}&name=file`;
  /** Holds answers back: await it before `comments.create` finishes. */
  sending: Promise<void> = Promise.resolve();
  file: { name: string; body: Buffer | string } = { name: 'x', body: '' };

  addComment(text: string, more: Partial<StubComment> = {}) {
    const comment = {
      id: `comment-${this.comments.length + 1}`,
      data: toProseMirror(text),
      createdAt: new Date(1_800_000_000_000 + this.comments.length).toJSON(),
      createdBy: { name: 'Reviewer' },
      ...more,
    };
    this.comments.push(comment);
    return comment;
  }

  url(name: string) {
    const query = new URLSearchParams({ doc: DOC, att: ATT, name });
    return `${OUTLINE}/share-viewer/?${query}`;
  }

  async install(context: BrowserContext) {
    await context.addCookies([
      { name: 'csrfToken', value: 'token%2F1', url: OUTLINE },
    ]);
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === 'blob:' || url.protocol === 'data:') {
        return route.fallback();
      }
      if (url.origin === SHARE && url.pathname === '/share-viewer-sandbox/') {
        return route.fulfill({
          contentType: TYPES['.html'],
          body: await readFile(path.join(APP, 'sandbox/index.html')),
        });
      }
      if (url.origin !== OUTLINE) {
        this.strays.push(url.href);
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname.endsWith('/comments.create')) await this.sending;
        return route.fulfill(this.#api(url, route.request()));
      }
      if (url.pathname.startsWith('/share-viewer/')) {
        const name =
          url.pathname.slice('/share-viewer/'.length) || 'index.html';
        const body = await readFile(path.join(APP, 'dist', name)).catch(
          () => null,
        );
        return body
          ? route.fulfill({
              contentType: typeOf(name),
              headers: {
                'content-security-policy': name.startsWith(
                  'assets/step.worker-',
                )
                  ? STEP_CSP
                  : PAGE_CSP,
              },
              body,
            })
          : route.fulfill({ status: 404 });
      }
      return route.fulfill({
        contentType: TYPES['.html'],
        body: `<!doctype html><title>Outline</title><h1>Outline page ${url.pathname}</h1>`,
      });
    });
  }

  #api(url: URL, request: Request) {
    const method = url.pathname.slice('/api/'.length);
    if (method === 'attachments.redirect') {
      return { contentType: typeOf(this.file.name), body: this.file.body };
    }
    const json = (data: unknown, status = 200) => ({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status === 200 ? { data } : { message: data }),
    });
    if (!this.signedIn) return json('Authentication required', 401);
    if (request.headers()['x-csrf-token'] !== 'token/1') {
      return json('CSRF token missing', 403);
    }
    const body = request.postDataJSON() as Record<string, string>;
    this.calls.push({ method, body });
    const target = this.comments.find((comment) => comment.id === body.id);
    switch (method) {
      case 'auth.info':
        return json({ user: { name: 'Joe' } });
      case 'documents.info':
        if (request.headers()['x-api-version'] !== '3') {
          return json('The stub answers version 3 only', 400);
        }
        return json({
          document: {
            id: DOC,
            title: 'Plate review',
            url: '/doc/plate-review-abc123',
            data: {
              type: 'doc',
              content: [
                {
                  type: 'text',
                  text: `Logged: ${this.url('file')}`,
                  marks: [{ type: 'link', attrs: { href: this.documentLink } }],
                },
              ],
            },
          },
        });
      case 'comments.list': {
        const { offset, limit } = body as unknown as Record<string, number>;
        return json(this.comments.slice(offset, offset + limit));
      }
      case 'comments.create':
        return json(
          this.addComment(body.text, {
            parentCommentId: body.parentCommentId,
            createdBy: { name: 'Joe' },
          }),
        );
      case 'comments.resolve':
      case 'comments.unresolve':
        if (target) {
          target.resolvedAt =
            method === 'comments.resolve' ? '2026-12-27T00:00:00Z' : null;
        }
        return json(target);
      default:
        return json(`Unexpected method ${method}`, 400);
    }
  }
}

export const test = base.extend<{ outline: OutlineStub }>({
  outline: async ({ context, page }, provide) => {
    const outline = new OutlineStub();
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('console', (message) => {
      if (/content security policy/i.test(message.text())) {
        problems.push(message.text());
      }
    });
    await outline.install(context);
    await provide(outline);
    base.expect(problems, 'page errors and CSP violations').toEqual([]);
    base.expect(outline.strays, 'requests to other hosts').toEqual([]);
  },
});
export { expect } from '@playwright/test';
