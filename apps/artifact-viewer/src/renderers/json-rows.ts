import { isContainer } from './parse-json';

export interface JsonRow {
  /** Position in the flattened document; a stable identity. */
  id: number;
  /** The enclosing row, or -1 for the document itself. */
  parent: number;
  depth: number;
  key: string;
  /** `$.a[0].b` or `$["a.b"]`, the anchor's pointer. */
  path: string;
  /** The pointer older pins carry, which does not quote keys. */
  plainPath: string;
  /** What to show: the value, or `[3]` / `{2}` for a container's size. */
  text: string;
  container: boolean;
}

const plainStep = (key: string, inArray: boolean) =>
  inArray ? `[${key}]` : `.${key}`;
/** Quotes a key that would otherwise read as more than one step. */
const step = (key: string, inArray: boolean) =>
  !inArray && /[.[\]]/.test(key)
    ? `[${JSON.stringify(key)}]`
    : plainStep(key, inArray);

/** Every key of a document in reading order. Not recursive: depth is data. */
export function flattenJson(document: unknown): JsonRow[] {
  const rows: JsonRow[] = [];
  const pending = [
    {
      value: document,
      parent: -1,
      depth: 0,
      key: '$',
      path: '$',
      plainPath: '$',
    },
  ];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { value, parent, depth, key, path, plainPath } = next;
    const id = rows.length;
    const container = isContainer(value);
    const entries = container ? Object.entries(value) : [];
    const isArray = Array.isArray(value);
    rows.push({
      id,
      parent,
      depth,
      key,
      path,
      plainPath,
      container,
      text: container
        ? isArray
          ? `[${entries.length}]`
          : `{${entries.length}}`
        : JSON.stringify(value),
    });
    for (const [childKey, child] of entries.reverse()) {
      pending.push({
        value: child as unknown,
        parent: id,
        depth: depth + 1,
        key: childKey,
        path: path + step(childKey, isArray),
        plainPath: plainPath + plainStep(childKey, isArray),
      });
    }
  }
  return rows;
}

/** The row a pin's pointer names. */
export const rowAt = (rows: JsonRow[], pointer: unknown) =>
  rows.find((row) => row.path === pointer) ??
  rows.find((row) => row.plainPath === pointer);

/** The rows that contain this one, nearest first. */
export function ancestorsOf(rows: JsonRow[], id: number): number[] {
  const found: number[] = [];
  for (let at = rows[id]?.parent ?? -1; at >= 0; at = rows[at].parent) {
    found.push(at);
  }
  return found;
}

/** The rows on show when only `open` containers show their contents. */
export function visibleRows(rows: JsonRow[], open: Set<number>): JsonRow[] {
  const visible = new Set<number>();
  return rows.filter((row) => {
    const shown =
      row.parent < 0 || (visible.has(row.parent) && open.has(row.parent));
    if (shown) visible.add(row.id);
    return shown;
  });
}

export function matchingRows(rows: JsonRow[], query: string): JsonRow[] {
  const wanted = query.toLowerCase();
  return rows.filter(
    (row) =>
      row.key.toLowerCase().includes(wanted) ||
      (!row.container && row.text.toLowerCase().includes(wanted)) ||
      row.path.toLowerCase().endsWith(wanted) ||
      row.plainPath.toLowerCase().endsWith(wanted),
  );
}
