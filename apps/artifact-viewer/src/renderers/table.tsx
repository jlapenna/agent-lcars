import 'tabulator-tables/dist/css/tabulator_simple.min.css';

import { use, useEffect, useMemo, useRef, useState } from 'react';
import {
  type CellComponent,
  type RowComponent,
  TabulatorFull as Tabulator,
} from 'tabulator-tables';

import { makeAnchor } from '../anchors';
import type { RendererProps } from '../renderer-props';
import { parseTable, pinnedColumn } from './table-data';

type RowData = Record<string, string | number>;

const ROW = 'row';
const fieldKey = (index: number) => `f${index}`;
/** Tabulator writes column titles as HTML. */
const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export default function TableRenderer({ file, mark, onPin }: RendererProps) {
  const text = use(file.text());
  const { fields, rows } = useMemo(
    () => parseTable(text, file.ext),
    [text, file.ext],
  );
  const holder = useRef<HTMLDivElement>(null);
  const [table, setTable] = useState<Tabulator | null>(null);
  const [filter, setFilter] = useState('');
  const [shown, setShown] = useState(rows.length);

  const pinCell = useRef<(cell: CellComponent) => void>(undefined);
  useEffect(() => {
    pinCell.current = (cell) => {
      const data = cell.getRow().getData() as RowData;
      const row = Number(data[ROW]);
      const index = fields.findIndex((_, i) => fieldKey(i) === cell.getField());
      const first = data[fieldKey(0)];
      const place = `row ${row}${first ? ` (${fields[0]}=${first})` : ''}`;
      if (index < 0) {
        onPin(makeAnchor('table', place, { row, col: '#' }));
        return;
      }
      const col = fields[index];
      const repeats = fields.indexOf(col) !== fields.lastIndexOf(col);
      onPin(
        makeAnchor(
          'table',
          `${place}, column ${repeats ? `${index + 1} ` : ''}"${col}"`,
          { row, col, index },
        ),
      );
    };
  });

  useEffect(() => {
    if (!holder.current) return;
    const created = new Tabulator(holder.current, {
      data: rows.map((row, index) => {
        const data: RowData = { [ROW]: index + 1 };
        // Skips the cells a sparse row does not have.
        row.forEach((cell, i) => (data[fieldKey(i)] = cell));
        return data;
      }),
      index: ROW,
      columns: [
        { title: '#', field: ROW, width: 64, hozAlign: 'right' },
        ...fields.map((field, index) => ({
          title: escapeHtml(field),
          field: fieldKey(index),
          headerFilter: 'input' as const,
          formatter: 'plaintext' as const,
          // One long cell must not push every other column off a phone.
          maxInitialWidth: 320,
        })),
      ],
      layout: 'fitDataFill',
      height: '100%',
    });
    created.on('tableBuilt', () => setTable(created));
    created.on('cellClick', (_event, cell) => pinCell.current?.(cell));
    created.on('dataFiltered', (_filters, found) => setShown(found.length));
    return () => {
      setTable(null);
      created.destroy();
    };
  }, [fields, rows]);

  useEffect(() => {
    const query = filter.trim().toLowerCase();
    if (!table) return;
    if (!query) {
      table.clearFilter(false);
      return;
    }
    table.setFilter((data: RowData) =>
      Object.entries(data).some(
        ([key, cell]) =>
          key !== ROW && String(cell).toLowerCase().includes(query),
      ),
    );
  }, [table, filter]);

  useEffect(() => {
    const details =
      mark?.anchor.kind === 'table' ? mark.anchor.details : undefined;
    if (!table || typeof details?.row !== 'number') return;
    // `false` when the row is not in this file any more.
    const row = table.getRow(details.row) as RowComponent | false;
    if (!row) return;
    const column = pinnedColumn(fields, details);
    const key = column < 0 ? ROW : fieldKey(column);
    let element: HTMLElement | undefined;
    let current = true;
    const show = () => {
      if (!current) return;
      // Looked up here: drawing a row replaces its cells.
      element = row.getCell(key).getElement();
      element.classList.add('picked');
      if (mark?.reveal) {
        element.scrollIntoView({ inline: 'center', block: 'nearest' });
      }
    };
    if (mark?.reveal) {
      if (
        !table.getRows('active').some((each) => each.getIndex() === details.row)
      ) {
        table.clearFilter(true);
        setFilter('');
      }
      // Rows off screen have no elements until the table scrolls to them.
      table
        .scrollToRow(details.row, 'center', true)
        .then(show, () => undefined);
    } else {
      show();
    }
    return () => {
      current = false;
      element?.classList.remove('picked');
    };
  }, [table, mark, fields]);

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="toolbar">
        <input
          type="search"
          className="field"
          aria-label="Filter all columns"
          placeholder="Filter all columns"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span className="text-ink-dim tabular-nums" role="status">
          {shown === rows.length ? '' : `${shown} of `}
          {rows.length} rows, {fields.length} columns
        </span>
      </div>
      <div className="min-h-0 flex-1">
        <div ref={holder} className="data-table" />
      </div>
    </div>
  );
}
