import { memo, use, useDeferredValue, useEffect, useState } from 'react';

import { makeAnchor } from '../anchors';
import type { RendererProps } from '../renderer-props';

function diffClass(line: string): string {
  if (line.startsWith('@@')) return 'diff-hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'diff-added';
  if (line.startsWith('-') && !line.startsWith('---')) return 'diff-removed';
  return '';
}

const Line = memo(function Line({
  number,
  text,
  className,
  picked,
}: {
  number: number;
  text: string;
  className: string;
  picked: boolean;
}) {
  return (
    <div
      className={`code-line ${className} ${picked ? 'picked' : ''}`}
      data-line={number}
    >
      <span className="code-number">{number}</span>
      <span>{text || ' '}</span>
    </div>
  );
});

export default function TextRenderer({ file, mark, onPin }: RendererProps) {
  const text = use(file.text());
  const [lines] = useState(() => text.split(/\r?\n/));
  const isDiff = file.ext === 'diff' || file.ext === 'patch';
  const [filter, setFilter] = useState('');
  const query = useDeferredValue(filter.trim().toLowerCase());

  const line = mark?.anchor.kind === 'line' ? mark.anchor.details?.line : null;
  const picked = typeof line === 'number' ? line : null;
  useEffect(() => {
    if (!mark?.reveal || picked === null) return;
    document
      .querySelector(`[data-line="${picked}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [mark, picked]);

  const shown = lines
    .map((content, index) => ({ content, number: index + 1 }))
    .filter(
      ({ content, number }) =>
        !query || number === picked || content.toLowerCase().includes(query),
    );

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="toolbar">
        <input
          type="search"
          className="field"
          aria-label="Filter lines"
          placeholder="Filter lines"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="text-ink-dim tabular-nums" role="status">
          {query
            ? `${shown.length} of ${lines.length} lines`
            : `${lines.length} lines`}
        </span>
      </div>
      {/* Rows take presses here, once, instead of a tab stop on every line. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div
        className="code min-h-0 flex-1 overflow-auto"
        onClick={(event) => {
          if (!getSelection()?.isCollapsed) return;
          const row = (event.target as Element).closest('[data-line]');
          const number = Number(row?.getAttribute('data-line'));
          if (number) {
            onPin(makeAnchor('line', `line ${number}`, { line: number }));
          }
        }}
      >
        {shown.map(({ content, number }) => (
          <Line
            key={number}
            number={number}
            text={content}
            className={isDiff ? diffClass(content) : ''}
            picked={number === picked}
          />
        ))}
      </div>
    </div>
  );
}
