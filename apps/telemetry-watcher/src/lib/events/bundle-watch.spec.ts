import { describe, expect, it } from 'vitest';

import { bundleReplaced } from './bundle-watch';

/** The answers of one check per later reading of the file. */
function checks(first: string | undefined, later: (string | undefined)[]) {
  const readings = [first, ...later];
  const check = bundleReplaced('/lcars.cjs', () => readings.shift());
  return later.map(() => check());
}

describe('bundleReplaced', () => {
  it('waits until a new bundle has held still for a check', () => {
    expect(checks('a', ['a', 'b', 'c', 'c'])).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it('ignores a missing file and one put back as it was', () => {
    expect(
      checks('a', [undefined, undefined, 'a', 'a', undefined, 'b', 'b']),
    ).toEqual([false, false, false, false, false, false, true]);
  });
});
