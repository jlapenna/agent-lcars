import Papa from 'papaparse';

import { isContainer, parseJson } from './parse-json';

export interface TableData {
  fields: string[];
  /**
   * Cell text by field position, so a field's name is never used as a key.
   * Sparse: records that share no keys must not fill a cell for every pair.
   */
  rows: string[][];
}

const cellText = (value: unknown) =>
  typeof value === 'object' && value !== null
    ? JSON.stringify(value)
    : String(value ?? '');

function parseJsonLines(text: string): TableData {
  const records = text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const value = parseJson(line);
      return new Map(
        isContainer(value) && !Array.isArray(value)
          ? Object.entries(value)
          : [['value', value]],
      );
    });
  const positions = new Map<string, number>();
  const rows = records.map((record) => {
    const row: string[] = [];
    for (const [field, value] of record) {
      const position = positions.get(field) ?? positions.size;
      positions.set(field, position);
      row[position] = cellText(value);
    }
    return row;
  });
  return { fields: [...positions.keys()], rows };
}

/**
 * The column a pin names, or -1. Names can repeat, so the position decides;
 * pins from before positions were written have only the name.
 */
export function pinnedColumn(
  fields: string[],
  { col, index }: { col?: unknown; index?: unknown },
): number {
  return typeof index === 'number' && fields[index] === col
    ? index
    : fields.indexOf(String(col));
}

export function parseTable(text: string, ext: string): TableData {
  if (ext === 'jsonl' || ext === 'ndjson') return parseJsonLines(text);
  const { data } = Papa.parse<string[]>(text, {
    skipEmptyLines: true,
    delimiter: ext === 'tsv' ? '\t' : '',
  });
  const [header = [], ...rows] = data;
  // A row longer than the header still shows every cell.
  const width = rows.reduce(
    (most, row) => Math.max(most, row.length),
    header.length,
  );
  return {
    fields: Array.from(
      { length: width },
      (_, index) => header[index] || `column ${index + 1}`,
    ),
    rows,
  };
}
