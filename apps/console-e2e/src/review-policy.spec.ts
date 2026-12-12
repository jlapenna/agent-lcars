import { expect, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { setE2eAdminUser, useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();
usePopulatedFixtures();

test('review policy Settings rejects concurrent operator edits', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await setE2eAdminUser(other);
  await Promise.all([page.goto('/settings'), other.goto('/settings')]);
  const label = 'Operator label requests while paused';
  const toggle = page.getByRole('checkbox', { name: label });
  await expect(toggle).toBeVisible();
  const original = await toggle.isChecked();
  await expect(
    page.getByText('review, review:claude', { exact: false }),
  ).toBeVisible();
  const automaticReviews = other.getByRole('checkbox', {
    name: 'Automatic model reviews',
  });
  await expect(automaticReviews).toBeChecked();
  await other
    .getByRole('checkbox', { name: 'Automatic approval while paused' })
    .check();
  await expect(
    other
      .getByRole('alert')
      .filter({ hasText: 'Turn off automatic model reviews' }),
  ).toHaveText(
    'Turn off automatic model reviews to enable automatic approval while paused.',
  );
  await expect(
    other.getByRole('button', { name: 'Save review policy' }),
  ).toBeDisabled();
  await automaticReviews.uncheck();
  await toggle.click();
  await page.getByRole('button', { name: 'Save review policy' }).click();
  await expect(page.getByText('Review policy saved.')).toBeVisible();
  try {
    await other.getByRole('button', { name: 'Save review policy' }).click();
    await expect(
      other.getByText(/Another operator saved changes/),
    ).toBeVisible();
    await page.reload();
    await expect(toggle).toBeChecked({ checked: !original });
  } finally {
    await toggle.setChecked(original);
    await page.getByRole('button', { name: 'Save review policy' }).click();
    await expect(page.getByText('Review policy saved.')).toBeVisible();
  }
});
