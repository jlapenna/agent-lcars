import { describe, expect, it } from 'vitest';

import { linksTo } from './attachment-link';
import type { ProseMirrorNode } from './outline-api';

const DOC = 'aaaaaaaa-0000-4000-8000-000000000001';
const ATT = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
const SHARE = 'https://share.lan.jlapenna.net';
const OUTLINE = 'https://outline.lan.jlapenna.net';

const linked = (...content: ProseMirrorNode[]) =>
  linksTo(
    {
      id: DOC,
      title: 'Plate',
      url: '/doc/plate',
      data: { type: 'doc', content: [{ type: 'paragraph', content }] },
    },
    ATT,
  );
const link = (href: string): ProseMirrorNode => ({
  type: 'text',
  text: 'file',
  marks: [{ type: 'link', attrs: { href } }],
});
const viewer = (origin: string, doc: string, att: string) =>
  `${origin}/share-viewer/?doc=${doc}&att=${att}&name=plate.png`;

describe('linksTo', () => {
  it.each([
    ['a viewer link', link(viewer(SHARE, DOC, ATT))],
    ['a viewer link on Outline', link(viewer(OUTLINE, DOC, ATT))],
    ['a file link', link(`/api/attachments.redirect?id=${ATT}`)],
    [
      'an image',
      {
        type: 'image',
        attrs: { src: `${OUTLINE}/api/attachments.redirect?id=${ATT}` },
      },
    ],
    [
      'an attached file',
      {
        type: 'attachment',
        attrs: { href: `/api/attachments.redirect?id=${ATT}` },
      },
    ],
  ])('accepts %s', (_, node) => {
    expect(linked(node)).toBe(true);
  });

  it.each([
    ['the address as text', { type: 'text', text: viewer(SHARE, DOC, ATT) }],
    [
      'a logged request',
      {
        type: 'code_block',
        content: [
          { type: 'text', text: `GET ${viewer(OUTLINE, DOC, ATT)} 200` },
        ],
      },
    ],
    ["another document's link", link(viewer(SHARE, OTHER, ATT))],
    ['a link to another file', link(viewer(SHARE, DOC, OTHER))],
    ['another site', link(viewer('https://example.com', DOC, ATT))],
    ['another page', link(`${SHARE}/search?doc=${DOC}&att=${ATT}`)],
    [
      'the address inside another',
      link(`${OUTLINE}/?next=${encodeURIComponent(viewer('', DOC, ATT))}`),
    ],
    ['an address that is not one', link('https://')],
  ])('refuses %s', (_, node) => {
    expect(linked(node)).toBe(false);
  });
});
