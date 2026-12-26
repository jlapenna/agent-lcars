import { expect, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();
usePopulatedFixtures();

test('an operator turns merge verification off on Settings', async ({
  page,
}) => {
  await page.goto('/settings');
  const verify = page.getByRole('checkbox', {
    name: 'Verify merged pull requests automatically',
  });
  const save = page.getByRole('button', { name: 'Save merge verification' });
  await expect(verify).toBeChecked();
  await expect(save).toBeDisabled();
  await verify.uncheck();
  await save.click();
  await expect(page.getByText('Merge verification saved.')).toBeVisible();
  await page.reload();
  await expect(verify).not.toBeChecked();
  await verify.check();
  await save.click();
  await expect(page.getByText('Merge verification saved.')).toBeVisible();
});
