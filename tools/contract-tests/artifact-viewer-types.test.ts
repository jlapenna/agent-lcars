import { expect, it } from 'vitest';

import { FILE_SURFACES } from '../../apps/artifact-viewer/src/surfaces';
import {
  MARKDOWN_EXTS,
  VIEWABLE_EXTS,
} from '../../apps/telemetry-watcher/src/lib/artifact/outline-adapter';

// `lcars artifact publish outline` links a file to the viewer by extension and
// the viewer picks a surface by extension. They are built separately, so a type
// added to one alone would be unreachable or open as a bare download
// (docs/artifacts.md §5.2 and §6.2).
it('links exactly the file types the viewer renders', () => {
  const rendered = FILE_SURFACES.flatMap((surface) => surface.extensions)
    .map((ext) => `.${ext}`)
    // Published as the document's own text, never as an attachment.
    .filter((ext) => !MARKDOWN_EXTS.has(ext));
  expect([...VIEWABLE_EXTS].sort()).toEqual(rendered.sort());
});
