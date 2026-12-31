import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

test('Jobs prototype keeps the desktop header menu and avatar square', async ({
  page,
}, testInfo) => {
  const prototype = resolve(
    dirname(testInfo.file),
    '../../../design/fleet-console.html',
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${pathToFileURL(prototype)}#work/jobs`);
  await expect(page.locator('body')).toHaveAttribute('data-work-page', 'jobs');

  const header = page.locator('[data-od-id="header-utilities"]');
  const menu = header.getByRole('button', { name: 'More console options' });
  const avatar = header.locator('.who .av');
  for (const control of [menu, avatar]) {
    expect(await control.boundingBox()).toMatchObject({
      width: 36,
      height: 36,
    });
  }
});
