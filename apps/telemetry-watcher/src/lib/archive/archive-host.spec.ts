import { expect, it } from 'vitest';

import { canArchive } from './archive-host';

it('leaves an invalid host name to the archiver process to report', () => {
  // Throwing here would stop event delivery too.
  expect(canArchive({ LCARS_ARCHIVE_HOST: '../other' }, '/nonexistent')).toBe(
    true,
  );
  expect(canArchive({ LCARS_ARCHIVE_HOST: 'other' }, '/nonexistent')).toBe(
    false,
  );
});
