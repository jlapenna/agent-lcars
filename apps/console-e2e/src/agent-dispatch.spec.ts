import { expect, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();
usePopulatedFixtures();

test('an operator turns a coding agent off on Settings', async ({ page }) => {
  await page.goto('/settings');
  const codex = page.getByRole('combobox', { name: 'Codex', exact: true });
  const save = page.getByRole('button', { name: 'Save coding agents' });
  await expect(codex).toHaveValue('On');
  await expect(save).toBeDisabled();
  await codex.selectOption('Off');
  await save.click();
  await expect(page.getByText('Coding agents saved.')).toBeVisible();
  await page.reload();
  await expect(codex).toHaveValue('Off');
  await codex.selectOption('On');
  await save.click();
  await expect(page.getByText('Coding agents saved.')).toBeVisible();
});
