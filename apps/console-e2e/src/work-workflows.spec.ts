import { expect, test } from '@playwright/test';

import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();

test('traces a workflow join by keyboard and previews a draft without submitting', async ({
  page,
}) => {
  await page.goto('/work/workflows');
  const example = page
    .locator('details')
    .filter({ hasText: 'Example workflow' });
  await expect(example).toBeVisible();
  await expect(example).toHaveAttribute('open', '');
  const sample = example.getByRole('region', { name: 'Sample outcomes' });
  await expect(sample.getByText('2 of 4 succeeded')).toBeVisible();
  await expect(sample.getByText('Reported improvements')).toBeVisible();
  const graph = example.getByRole('region', { name: 'Step dependencies' });
  await expect(graph.locator('svg path')).toHaveCount(4);
  const api = graph.getByRole('button', { name: /^api ·/ });
  await api.focus();
  await page.keyboard.press('Enter');
  await expect(graph.getByText('Implement the new endpoint')).toBeVisible();
  await graph
    .getByRole('group', { name: 'Selected step' })
    .getByRole('button', { name: /verify/ })
    .click();
  await expect(graph.getByText('After all prerequisites merge')).toBeVisible();
  await graph.getByRole('button', { name: /^ui · .*EGM Lite/ }).click();
  const step = graph.getByRole('group', { name: 'Selected step' });
  await step.getByRole('button', { name: 'Plan' }).click();
  await expect(step.getByRole('progressbar')).toHaveAttribute(
    'aria-valuenow',
    '1',
  );
  await expect(step.getByText('Wire the endpoint')).toBeVisible();
  await step.getByRole('button', { name: 'Evidence' }).click();
  await expect(step.getByText('pending', { exact: true })).toBeVisible();
  await expect(
    step.getByText('Waiting for the preview deployment'),
  ).toBeVisible();
  await expect(step.getByRole('link')).toHaveCount(0);
  await page.getByRole('button', { name: 'New workflow' }).click();
  const dialog = page.getByRole('dialog', { name: 'New workflow' });
  await expect(
    dialog.getByRole('region', { name: 'Step dependencies' }),
  ).toBeVisible();
  await dialog.getByLabel(/^Workflow plan/).fill('{');
  await expect(
    dialog.getByRole('button', { name: 'Start workflow' }),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
