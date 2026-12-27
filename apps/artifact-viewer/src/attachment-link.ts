import { OUTLINE_ORIGIN, SHARE_ORIGIN } from './deployment';
import type { OutlineDocument, ProseMirrorNode } from './outline-api';

/** Where a node leads: its links, or the file an image or embed shows. */
function* targetsIn(node: ProseMirrorNode): Generator<unknown> {
  yield node.attrs?.href;
  yield node.attrs?.src;
  for (const mark of node.marks ?? []) {
    if (mark.type === 'link') yield mark.attrs?.href;
  }
  for (const child of node.content ?? []) yield* targetsIn(child);
}

/**
 * Whether a document links to an attachment as its own (docs/artifacts.md
 * §6.1). An address can pair any two, and Outline keeps no other record.
 */
export function linksTo(
  document: OutlineDocument,
  attachmentId: string,
): boolean {
  for (const target of targetsIn(document.data)) {
    if (typeof target !== 'string' || !URL.canParse(target, OUTLINE_ORIGIN)) {
      continue;
    }
    const { origin, pathname, searchParams } = new URL(target, OUTLINE_ORIGIN);
    if (
      origin === OUTLINE_ORIGIN &&
      pathname === '/api/attachments.redirect' &&
      searchParams.get('id') === attachmentId
    ) {
      return true;
    }
    if (
      (origin === OUTLINE_ORIGIN || origin === SHARE_ORIGIN) &&
      /^\/share-viewer\/?$/.test(pathname) &&
      searchParams.get('doc') === document.id &&
      searchParams.get('att') === attachmentId
    ) {
      return true;
    }
  }
  return false;
}
