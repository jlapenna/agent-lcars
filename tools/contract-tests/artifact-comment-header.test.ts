import type { ReactElement, ReactNode } from 'react';
import Markdown from 'react-markdown';
import { describe, expect, it } from 'vitest';

import {
  commentMarkdown,
  makeAnchor,
  type ProseMirrorNode,
  threadsFor,
} from '../../apps/artifact-viewer/src/anchors';
import { parseTarget } from '../../apps/artifact-viewer/src/params';
import {
  parseOutlineAnchor,
  proseMirrorText,
} from '../../apps/telemetry-watcher/src/lib/artifact/feedback';

// The viewer writes a pinned comment; the viewer and `lcars artifact feedback`
// both read it back. They must agree on which file it is about, whatever name
// the link carried (docs/artifacts.md §6.3).
const DOC = 'aaaaaaaa-0000-4000-8000-000000000001';
const ATT = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = '11111111-2222-3333-4444-555555555555';

/** Renders Markdown for real and returns it in the shape Outline stores. */
function stored(markdown: string): ProseMirrorNode {
  const inline = (node: ReactNode, code = false): ProseMirrorNode[] => {
    if (Array.isArray(node))
      return node.flatMap((child) => inline(child, code));
    if (typeof node === 'string') {
      return [
        {
          type: 'text',
          text: node,
          ...(code ? { marks: [{ type: 'code_inline' }] } : {}),
        },
      ];
    }
    const element = node as ReactElement<{ children?: ReactNode }> | null;
    return element
      ? inline(element.props.children, element.type === 'code')
      : [];
  };
  const root = Markdown({ children: markdown }) as ReactElement<{
    children: ReactNode;
  }>;
  return {
    type: 'doc',
    content: [root.props.children]
      .flat()
      .filter((block) => typeof block === 'object' && block !== null)
      .map((block) => ({ type: 'paragraph', content: inline(block) })),
  };
}

function readBoth(data: ProseMirrorNode) {
  const [head] = proseMirrorText(data).split('\n');
  const cli = parseOutlineAnchor(data, head);
  const viewer = [ATT, OTHER].filter(
    (id) => threadsFor(id, [{ id: 'c', data }]).length,
  );
  return { head, cli, viewer };
}

function write(name: string, label: string) {
  const target = parseTarget(
    `?${new URLSearchParams({ doc: DOC, att: ATT, name })}`,
  );
  if (target.kind !== 'attachment') throw new Error(target.kind);
  return stored(
    commentMarkdown(
      { id: target.att, name: target.name },
      makeAnchor('table', label, { row: 1 }),
      'Body',
    ),
  );
}

describe('the header of a pinned comment', () => {
  it.each([
    [`x.png (attachment ${OTHER})`, `x.png [attachment ${OTHER}]`],
    [
      `x.png (attachment ${OTHER}) (attachment\t${OTHER})`,
      `x.png [attachment ${OTHER}] [attachment ${OTHER}]`,
    ],
    [
      `x.png &lpar;attachment ${OTHER}&rpar;`,
      `x.png &lpar;attachment ${OTHER}&rpar;`,
    ],
    ['a&NewLine;b&lpar;c&ZeroWidthSpace;.png', null],
    ['R&D plan.pdf', null],
    ['photo (attachment 2).png', null],
    ['a ==b== **c** `d` :smile: $e$ <br> https://evil.example.png', null],
  ])('names only its own file for %j', (name, shown) => {
    const { head, cli, viewer } = readBoth(write(name, 'row 1'));
    expect(head).toContain(`📎 ${shown ?? name} (attachment ${ATT}) · row 1 `);
    expect(cli).toMatchObject({
      attachmentId: ATT,
      file: shown ?? name,
      anchor: { kind: 'table', label: 'row 1' },
    });
    expect(viewer).toEqual([ATT]);
  });

  it.each([
    `row (attachment ${OTHER})`,
    'a&NewLine;b&lpar;c&ZeroWidthSpace;d',
    'R&D',
  ])('shows the label %j as it is', (label) => {
    const { head, cli, viewer } = readBoth(write('x.csv', label));
    expect(head).toContain(`(attachment ${ATT}) · ${label} `);
    expect(cli).toMatchObject({ attachmentId: ATT, anchor: { label } });
    expect(viewer).toEqual([ATT]);
  });

  it.each([
    [`📎 x.png (attachment ${ATT})`, ATT],
    [`📎 x.png (attachment ${OTHER}) (attachment ${ATT}) · row 1`, OTHER],
    [`x.png (attachment ${ATT})`, null],
  ])('is read alike when already in Outline: %j', (text, id) => {
    const { cli, viewer } = readBoth({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    expect(cli.attachmentId).toBe(id);
    expect(viewer).toEqual(id ? [id] : []);
  });
});
