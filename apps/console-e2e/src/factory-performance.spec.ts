import { expect, test } from '@playwright/test';

import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import { NATIVE_WORK_ID, seedFactoryReceipt } from './util/native-work';

useE2eAdminBeforeEach();

test('compares acceptance coverage and traces a regression to its Work', async ({
  page,
}) => {
  const clear = await seedFactoryReceipt();
  try {
    await page.goto('/work/performance');
    const table = page.getByRole('table', { name: 'Factory outcomes' });
    const coverage = table
      .getByRole('row')
      .filter({ hasText: 'Acceptance coverage' });
    await expect(coverage).toContainText('100%');
    await expect(
      table.getByRole('columnheader', { name: 'Previous 7 days' }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Regression', exact: true }),
    ).toHaveAttribute('href', '/work/' + NATIVE_WORK_ID);

    const panel = (name: string) =>
      page.locator('section.ops-panel').filter({
        has: page.getByRole('heading', { name, exact: true }),
      });
    await expect(panel('Unfinished follow-ups')).toContainText('#4256');
    await expect(panel('Unfinished follow-ups')).not.toContainText('#4255');
    await expect(panel('Verified and recovered')).toContainText('#4255');

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const tabs = page.getByRole('navigation', { name: 'Work pages' });
      const toggle = tabs.getByRole('button', {
        name: 'Work pages · Performance',
      });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await toggle.click();
      const links = tabs.getByRole('link');
      await expect(links).toHaveText([
        'Home',
        'Items',
        'Workflows',
        'Schedules',
        'Jobs',
        'Issue sources',
        'Performance',
      ]);
      await expect(tabs.locator('[aria-current="page"]')).toHaveText(
        'Performance',
      );
      const boxes = await links.evaluateAll((links) =>
        links.map((link) => {
          const { top, left, right, height } = link.getBoundingClientRect();
          return { top, left, right, height };
        }),
      );
      for (const box of boxes) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      expect(boxes.at(-1)!.top).toBeGreaterThan(boxes[0]!.top);
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await coverage.scrollIntoViewIfNeeded();
      await expect(coverage).toBeInViewport({ ratio: 1 });
      await expect(
        coverage.getByRole('cell', { name: /Last 7 days.*100%/ }),
      ).toBeInViewport({ ratio: 1 });
      await expect(
        coverage.getByRole('cell', {
          name: /Previous 7 days.*0 of 0 criteria/,
        }),
      ).toBeInViewport({ ratio: 1 });
    }
  } finally {
    await clear();
  }
});
