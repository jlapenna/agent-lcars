/** What the address asks for (docs/artifacts.md §6.1). */
export type Target =
  | { kind: 'attachment'; doc: string; att: string; name: string }
  | { kind: 'document'; doc: string }
  | { kind: 'invalid'; reason: string };

export function parseTarget(search: string): Target {
  const query = new URLSearchParams(search);
  const doc = query.get('doc');
  const att = query.get('att');
  if (!doc) {
    return {
      kind: 'invalid',
      reason: 'This link does not name an Outline document.',
    };
  }
  if (!att || query.get('viewer') === 'outline') {
    return { kind: 'document', doc };
  }
  return { kind: 'attachment', doc, att, name: query.get('name') || 'file' };
}

export function extensionOf(name: string): string {
  return name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
}
