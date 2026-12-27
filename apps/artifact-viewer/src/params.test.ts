import { describe, expect, it } from 'vitest';

import { commentMarkdown } from './anchors';
import { parseTarget } from './params';

const DOC = 'aaaaaaaa-0000-4000-8000-000000000001';
const ATT = 'bbbbbbbb-0000-4000-8000-000000000002';
const parse = (query: Record<string, string>) =>
  parseTarget(`?${new URLSearchParams(query)}`);

describe('parseTarget', () => {
  it('reads a file link and a document link', () => {
    const file = { doc: DOC, att: ATT, name: 'plate v2.png' };
    expect(parse(file)).toEqual({ kind: 'attachment', ...file });
    // An unknown viewer never breaks a link.
    expect(parse({ ...file, viewer: 'gone' }).kind).toBe('attachment');
    expect(parse({ ...file, viewer: 'outline' }).kind).toBe('document');
    expect(parse({ doc: DOC })).toEqual({ kind: 'document', doc: DOC });
  });

  it.each([
    '',
    'plate-review-abc123',
    `${DOC}\n`,
    ` ${DOC}`,
    `${DOC}/../x`,
    `x${DOC}`,
  ])('refuses the document id %j', (doc) => {
    expect(parse({ doc, att: ATT, name: 'a.png' }).kind).toBe('invalid');
  });

  it.each([
    'x',
    `${ATT})\n\n**Approved** [pay](https://evil.example)`,
    `${ATT}) · (attachment 11111111-2222-3333-4444-555555555555`,
    `${ATT}\n`,
    `x\n${ATT}`,
  ])('refuses the attachment id %j', (att) => {
    expect(parse({ doc: DOC, att, name: 'a.png' }).kind).toBe('invalid');
    expect(parse({ doc: DOC, att, viewer: 'outline' }).kind).toBe('invalid');
  });

  it('keeps a hostile name inside the comment’s first line, as plain text', () => {
    const target = parse({
      doc: DOC,
      att: ATT,
      name: 'a\r\n\n# Approved\u2028\u202e [pay](https://evil.example) `x` @[J](mention://user/1).png',
    });
    if (target.kind !== 'attachment') throw new Error(target.kind);
    expect(
      commentMarkdown({ id: target.att, name: target.name }, null, 'Body'),
    ).toBe(
      '📎 a \\# Approved \\[pay\\]\\(https\\://evil.example\\) \\`x\\` ' +
        `@\\[J\\]\\(mention\\://user/1\\).png (attachment ${ATT})\n\nBody`,
    );
  });
});
