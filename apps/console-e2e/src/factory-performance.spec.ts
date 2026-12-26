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
      const [home, items, workflows, schedules, jobs, sources, performance] =
        await tabs.getByRole('link').evaluateAll((links) =>
          links.map((link) => {
            const { top, left, right } = link.getBoundingClientRect();
            return { top, left, right };
          }),
        );
      expect(jobs.top).toBeGreaterThan(home.top);
      expect(jobs.left).toBe(home.left);
      expect(jobs.right).toBe(home.right);
      expect(sources.left).toBe(items.left);
      expect(sources.right).toBe(workflows.right);
      expect(performance.left).toBe(schedules.left);
      expect(performance.right).toBe(schedules.right);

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
