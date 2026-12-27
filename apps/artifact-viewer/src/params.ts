/** What the address asks for (docs/artifacts.md §6.1). */
export type Target =
  | { kind: 'attachment'; doc: string; att: string; name: string }
  | { kind: 'document'; doc: string }
  | { kind: 'invalid'; reason: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** One line of plain text: no line breaks, control or invisible characters. */
export const oneLine = (text: string) =>
  text.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();

/**
 * Anyone can write a link, and these values end up in a comment the reader
 * posts under their own name. So the ids must be exactly ids, and the name,
 * which only the link carries, is reduced to one line here for every use.
 */
export function parseTarget(search: string): Target {
  const query = new URLSearchParams(search);
  const doc = query.get('doc') ?? '';
  const att = query.get('att');
  if (!UUID.test(doc)) {
    return {
      kind: 'invalid',
      reason: 'This link does not name an Outline document.',
    };
  }
  if (att && !UUID.test(att)) {
    return {
      kind: 'invalid',
      reason: 'This link does not name an Outline attachment.',
    };
  }
  if (!att || query.get('viewer') === 'outline') {
    return { kind: 'document', doc };
  }
  const name = oneLine(query.get('name') ?? '') || 'file';
  return { kind: 'attachment', doc, att, name };
}

export function extensionOf(name: string): string {
  return name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
}
