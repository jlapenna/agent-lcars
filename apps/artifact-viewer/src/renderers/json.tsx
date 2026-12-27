import { use, useEffect, useMemo, useState } from 'react';

import { makeAnchor } from '../anchors';
import type { RendererProps } from '../renderer-props';
import {
  ancestorsOf,
  flattenJson,
  matchingRows,
  rowAt,
  visibleRows,
} from './json-rows';
import { parseJson } from './parse-json';

const OPEN_DEPTH = 3;

export default function JsonRenderer({ file, mark, onPin }: RendererProps) {
  const text = use(file.text());
  const rows = useMemo(() => flattenJson(parseJson(text)), [text]);
  const containers = useMemo(() => rows.filter((row) => row.container), [rows]);
  const [open, setOpen] = useState(
    () =>
      new Set(
        containers.filter((row) => row.depth < OPEN_DEPTH).map((row) => row.id),
      ),
  );
  const [query, setQuery] = useState('');
  const matches = useMemo(
    () =>
      new Set(
        query.trim()
          ? matchingRows(rows, query.trim()).map((row) => row.id)
          : [],
      ),
    [rows, query],
  );

  const pointer =
    mark?.anchor.kind === 'json' ? mark.anchor.details?.pointer : undefined;
  const picked = useMemo(
    () => (pointer ? rowAt(rows, pointer) : undefined),
    [rows, pointer],
  );
  const [revealed, setRevealed] = useState<typeof mark>(null);
  if (mark !== revealed) {
    setRevealed(mark);
    if (mark?.reveal && picked) {
      setOpen(new Set([...open, ...ancestorsOf(rows, picked.id)]));
    }
  }
  useEffect(() => {
    if (!mark?.reveal || !picked) return;
    document
      .querySelector(`[data-row="${picked.id}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [mark, picked]);

  const search = (value: string) => {
    setQuery(value);
    if (!value.trim()) return;
    const found = matchingRows(rows, value.trim());
    const needed = found.flatMap((row) => ancestorsOf(rows, row.id));
    setOpen(new Set([...open, ...needed]));
  };
  const toggle = (id: number) => {
    const next = new Set(open);
    if (!next.delete(id)) next.add(id);
    setOpen(next);
  };

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="toolbar">
        <input
          type="search"
          className="field"
          aria-label="Search keys and values"
          placeholder="Search keys and values"
          value={query}
          onChange={(event) => search(event.target.value)}
        />
        {query.trim() && (
          <span className="text-ink-dim tabular-nums" role="status">
            {matches.size} found
          </span>
        )}
        <button
          type="button"
          className="button"
          onClick={() => setOpen(new Set(containers.map((row) => row.id)))}
        >
          Expand all
        </button>
        <button
          type="button"
          className="button"
          onClick={() => setOpen(new Set([0]))}
        >
          Collapse all
        </button>
      </div>
      <ul className="code min-h-0 flex-1 overflow-auto py-2">
        {visibleRows(rows, open).map((row) => (
          <li
            key={row.id}
            data-row={row.id}
            className={`json-row ${row === picked ? 'picked' : ''}`}
            style={{ paddingInlineStart: `${row.depth * 1.25}rem` }}
          >
            {row.container ? (
              <button
                type="button"
                className="json-toggle"
                aria-expanded={open.has(row.id)}
                aria-label={`Contents of ${row.path}`}
                onClick={() => toggle(row.id)}
              />
            ) : (
              <span className="json-toggle" />
            )}
            <button
              type="button"
              className="json-entry"
              onClick={() =>
                onPin(
                  makeAnchor('json', `path ${row.path}`, { pointer: row.path }),
                )
              }
            >
              <span
                className={
                  matches.has(row.id) ? 'json-match' : 'text-accent-ink'
                }
              >
                {row.key}
              </span>
              <span className={row.container ? 'text-ink-dim' : ''}>
                {row.text}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
