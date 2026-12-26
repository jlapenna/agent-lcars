import { expect, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();
usePopulatedFixtures();

test('an operator chooses which runs use a driver on Settings', async ({
  page,
}) => {
  await page.goto('/settings');
  const codex = page.getByRole('combobox', { name: 'Codex', exact: true });
  const save = page.getByRole('button', { name: 'Save runner drivers' });
  await expect(codex).toHaveValue('off');
  await expect(save).toBeDisabled();
  await codex.selectOption('except-reviews');
  await save.click();
  await expect(page.getByText('Runner drivers saved.')).toBeVisible();
  await page.reload();
  await expect(codex).toHaveValue('except-reviews');
  await codex.selectOption('off');
  await save.click();
  await expect(page.getByText('Runner drivers saved.')).toBeVisible();
});
