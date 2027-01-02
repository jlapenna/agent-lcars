import { join } from 'node:path';

import { expect, test } from '@playwright/test';

test('a phone shows the match after a long Bash output prefix', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  // Mirror TranscriptMatches without querying the transcript index. Search
  // can retain up to 120 characters before the only occurrence of the term.
  await page.setContent(`
    <article class="transcript-match">
      <ul><li><b>Output · Bash</b> ${'a'.repeat(120)} timeout</li></ul>
    </article>
  `);
  await page.addStyleTag({
    path: join(__dirname, '../../console/src/app/global.css'),
  });

  const passage = page.getByRole('listitem').filter({ hasText: 'timeout' });
  await expect(passage).toBeVisible();
  const overflow = await passage.evaluate((item) => ({
    horizontal: item.scrollWidth - item.clientWidth,
    vertical: item.scrollHeight - item.clientHeight,
  }));
  expect(overflow).toEqual({ horizontal: 0, vertical: 0 });
});
