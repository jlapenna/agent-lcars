import { describe, expect, it } from 'vitest';

import { commentMarkdown, makeAnchor, rootBody, threadsFor } from './anchors';
import {
  linksTo,
  type OutlineComment,
  type ProseMirrorNode,
} from './outline-api';

const ATT = '11111111-2222-3333-4444-555555555555';
const file = { id: ATT, name: 'plate_v2.png' };

const text = (value: string, mark?: string): ProseMirrorNode => ({
  type: 'text',
  text: value,
  ...(mark ? { marks: [{ type: mark }] } : {}),
});
const doc = (...paragraphs: ProseMirrorNode[][]): ProseMirrorNode => ({
  type: 'doc',
  content: paragraphs.map((content) => ({ type: 'paragraph', content })),
});
const comment = (
  id: string,
  data: ProseMirrorNode,
  more: Partial<OutlineComment> = {},
): OutlineComment => ({ id, data, ...more });

describe('pinned comment wire format', () => {
  it('writes the documented first paragraph', () => {
    const anchor = makeAnchor('image', 'pixel 420, 180', { x: 420, y: 180 });
    expect(commentMarkdown(file, anchor, 'Tighten the spacing.')).toBe(
      `📎 plate\\_v2.png (attachment ${ATT}) · pixel 420, 180 ` +
        '`lcars-anchor:{"version":1,"kind":"image","label":"pixel 420, 180","details":{"x":420,"y":180}}`' +
        '\n\nTighten the spacing.',
    );
  });

  it('names only the file for a comment on all of it', () => {
    expect(commentMarkdown(file, null, 'Looks good.')).toBe(
      `📎 plate\\_v2.png (attachment ${ATT})\n\nLooks good.`,
    );
  });

  it('keeps a backtick in a label from ending the code token', () => {
    const anchor = makeAnchor('table', 'row 1 (cmd=`ls`)', { row: 1 });
    const [, token] = commentMarkdown(file, anchor, 'x').match(
      /`lcars-anchor:([^`]*)`/,
    ) as RegExpMatchArray;
    expect(JSON.parse(token)).toEqual(anchor);
  });
});

describe('threadsFor', () => {
  const head = (suffix: string) =>
    text(`📎 plate (attachment ${ATT})${suffix}`);

  it('reads anchors, joins replies and leaves out other files', () => {
    const anchor = makeAnchor('line', 'line 3', { line: 3 });
    const threads = threadsFor(ATT, [
      comment('late', doc([head('')], [text('Whole file')]), {
        createdAt: '2026-01-02',
      }),
      comment(
        'early',
        doc(
          [
            head(' · line 3 '),
            text(`lcars-anchor:${JSON.stringify(anchor)}`, 'code_inline'),
          ],
          [text('Fix this')],
        ),
        { createdAt: '2026-01-01' },
      ),
      comment('reply', doc([text('Done')]), { parentCommentId: 'early' }),
      comment('other', doc([text('📎 other (attachment 999)')])),
    ]);
    expect(threads.map((thread) => thread.root.id)).toEqual(['early', 'late']);
    expect(threads[0].anchor).toEqual(anchor);
    expect(threads[0].replies.map((reply) => reply.id)).toEqual(['reply']);
    expect(rootBody(threads[0].root)).toBe('Fix this');
    expect(threads[1].anchor).toBeNull();
  });

  it('falls back to the label when the token is missing or malformed', () => {
    const [plain, broken] = threadsFor(ATT, [
      comment('plain', doc([head(' · line 7')])),
      comment(
        'broken',
        doc([head(' · line 8 '), text('lcars-anchor:{nope', 'code_inline')]),
      ),
    ]);
    expect(plain.anchor).toMatchObject({ kind: 'legacy', label: 'line 7' });
    expect(broken.anchor).toMatchObject({ kind: 'legacy', label: 'line 8' });
  });
});

describe('linksTo', () => {
  const linked = (text: string) =>
    linksTo({ title: 'Plate', url: '/doc/plate', text }, ID);
  const ID = 'bbbbbbbb-0000-4000-8000-000000000002';

  it('needs a link to the file, not a mention of it', () => {
    expect(linked(`[a](https://x/share-viewer/?doc=1&att=${ID}&name=a)`)).toBe(
      true,
    );
    expect(linked(`![a](/api/attachments.redirect?id=${ID})`)).toBe(true);
    expect(linked(`📎 a.png (attachment ${ID})`)).toBe(false);
    expect(linked('')).toBe(false);
  });
});
