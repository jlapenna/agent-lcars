import { describe, expect, it } from 'vitest';

import { parseTable } from './table-data';

describe('parseTable', () => {
  it('keeps repeated, dotted, empty and hostile column names apart', () => {
    expect(parseTable('id,a.b,id,,__proto__\n1,2,3,4,5', 'csv')).toEqual({
      fields: ['id', 'a.b', 'id', 'column 4', '__proto__'],
      rows: [['1', '2', '3', '4', '5']],
    });
  });

  it('splits TSV on tabs only', () => {
    expect(parseTable('a\tb\n1,5\t2', 'tsv').rows).toEqual([['1,5', '2']]);
  });

  it('collects JSON Lines fields across records', () => {
    expect(parseTable('{"a":1}\n\n{"b":{"c":2}}\n7\n', 'jsonl')).toEqual({
      fields: ['a', 'b', 'value'],
      rows: [
        ['1', '', ''],
        ['', '{"c":2}', ''],
        ['', '', '7'],
      ],
    });
  });
});
