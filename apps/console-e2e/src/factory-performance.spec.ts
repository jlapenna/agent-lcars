import { expect, test } from '@playwright/test';

import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import { NATIVE_WORK_ID, seedFactoryReceipt } from './util/native-work';

useE2eAdminBeforeEach();

test('compares acceptance coverage and traces a verification to its Work', async ({
  page,
}) => {
  const clear = await seedFactoryReceipt();
  try {
    await page.goto('/work/performance');
    const table = page.getByRole('table', { name: 'Factory outcomes' });
    await expect(
      table.getByRole('row').filter({ hasText: 'Acceptance coverage' }),
    ).toContainText('100%');
    await expect(
      page.getByRole('link', { name: 'Verification', exact: true }),
    ).toHaveAttribute('href', '/work/' + NATIVE_WORK_ID);
    await page
      .getByText('Agent-reported test results', { exact: true })
      .click();
    await expect(
      page.getByText(/Work evidence appears on the delivered PR/),
    ).toBeVisible();
  } finally {
    await clear();
  }
});
