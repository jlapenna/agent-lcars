import { expect, it } from 'vitest';

import { archiveMode } from './archive-host';

it('leaves an invalid host name to the archiver process to report', () => {
  // Throwing here would stop event delivery too.
  expect(archiveMode({ LCARS_ARCHIVE_HOST: '../other' }, '/nonexistent')).toBe(
    'upload',
  );
  expect(archiveMode({ LCARS_ARCHIVE_HOST: 'other' }, '/nonexistent')).toBe(
    'off',
  );
});
