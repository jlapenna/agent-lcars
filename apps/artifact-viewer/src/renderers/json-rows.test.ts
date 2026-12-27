import { describe, expect, it } from 'vitest';

import {
  ancestorsOf,
  flattenJson,
  matchingRows,
  rowAt,
  visibleRows,
} from './json-rows';

const rows = flattenJson({ jobs: [{ name: 'build' }, null], ok: true });

describe('JSON rows', () => {
  it('lists every key in order with its anchor path', () => {
    expect(rows.map((row) => `${row.path} ${row.text}`)).toEqual([
      '$ {2}',
      '$.jobs [2]',
      '$.jobs[0] {1}',
      '$.jobs[0].name "build"',
      '$.jobs[1] null',
      '$.ok true',
    ]);
  });

  it('tells a dotted key from a nested one, and still reads older pins', () => {
    const dotted = flattenJson({ 'a.b': 1, a: { b: 2 }, 'c[0]': 3, 'd e': 4 });
    expect(
      dotted.filter((row) => !row.container).map((row) => row.path),
    ).toEqual(['$["a.b"]', '$.a.b', '$["c[0]"]', '$.d e']);
    expect(rowAt(dotted, '$["a.b"]')?.text).toBe('1');
    expect(rowAt(dotted, '$.a.b')?.text).toBe('2');
    expect(rowAt(dotted, '$.c[0]')?.text).toBe('3');
    expect(rowAt(dotted, '$.gone')).toBeUndefined();
  });

  it('hides everything inside a closed container', () => {
    // `2` is open, but its own container `1` is not.
    expect(visibleRows(rows, new Set([0, 2])).map((row) => row.path)).toEqual([
      '$',
      '$.jobs',
      '$.ok',
    ]);
  });

  it('finds keys, values and path ends, and what must open to show them', () => {
    expect(matchingRows(rows, 'BUILD').map((row) => row.path)).toEqual([
      '$.jobs[0].name',
    ]);
    expect(matchingRows(rows, 'jobs[1]').map((row) => row.id)).toEqual([4]);
    expect(ancestorsOf(rows, 3)).toEqual([2, 1, 0]);
  });
});
