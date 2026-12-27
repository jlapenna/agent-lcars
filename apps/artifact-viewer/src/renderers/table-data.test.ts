import { describe, expect, it } from 'vitest';

import { parseTable, pinnedColumn } from './table-data';

describe('parseTable', () => {
  it('keeps repeated, dotted, empty and hostile column names apart', () => {
    expect(parseTable('id,a.b,id,,__proto__\n1,2,3,4,5', 'csv')).toEqual({
      fields: ['id', 'a.b', 'id', 'column 4', '__proto__'],
      rows: [['1', '2', '3', '4', '5']],
    });
  });

  it('counts an empty final TSV cell beyond the header width', () => {
    expect(parseTable('a\tb\n1\t2\t', 'tsv')).toEqual({
      fields: ['a', 'b', 'column 3'],
      rows: [['1', '2', '']],
    });
  });

  it('splits TSV on tabs only', () => {
    expect(parseTable('a\tb\n1,5\t2', 'tsv').rows).toEqual([['1,5', '2']]);
  });

  it('keeps an unnamed first column', () => {
    expect(parseTable('\tname\tscore\n0\tAda\t98\n', 'tsv')).toEqual({
      fields: ['column 1', 'name', 'score'],
      rows: [['0', 'Ada', '98']],
    });
  });

  it('shows JSON Lines numbers as written', () => {
    expect(
      parseTable(
        '{"id":9007199254740993,"n":{"x":1.10}}\n12345678901234567890',
        'jsonl',
      ),
    ).toEqual({
      fields: ['id', 'n', 'value'],
      rows: [
        ['9007199254740993', '{"x":1.10}'],
        [undefined, undefined, '12345678901234567890'],
      ],
    });
  });

  it('collects JSON Lines fields across records', () => {
    expect(parseTable('{"a":1}\n\n{"b":{"c":2}}\n7\n', 'jsonl')).toEqual({
      fields: ['a', 'b', 'value'],
      rows: [['1'], [undefined, '{"c":2}'], [undefined, undefined, '7']],
    });
  });
});

describe('pinnedColumn', () => {
  const fields = ['id', 'a.b', 'id'];

  it('tells repeated names apart, and finds older pins by name', () => {
    expect(pinnedColumn(fields, { col: 'id', index: 2 })).toBe(2);
    expect(pinnedColumn(fields, { col: 'id' })).toBe(0);
    expect(pinnedColumn(fields, { col: 'a.b', index: 9 })).toBe(1);
    expect(pinnedColumn(fields, { col: '#' })).toBe(-1);
  });
});
