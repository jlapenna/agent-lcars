import { expect, test } from '@playwright/test';

import { E2E_ITEM_NUMBERS, usePopulatedFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import { workAdminHeaders } from './util/native-work';
import {
  finishDashboardRun,
  updateDashboardAnchor,
} from './util/orchestrator-seed';

useE2eAdminBeforeEach();
usePopulatedFixtures();

test.describe('live authoritative dashboards', () => {
  for (const { route, issue } of [
    { route: '/', issue: E2E_ITEM_NUMBERS.postDeploy },
    { route: '/inbox', issue: E2E_ITEM_NUMBERS.humanNeeded },
    { route: '/agents', issue: E2E_ITEM_NUMBERS.readyForAgent },
  ]) {
    test(`durable changes reach an already-open ${route} with scope intact`, async ({
      page,
    }) => {
      const url = `${route}?repo=supersprinklesracing%2Fsprinkles`;
      await page.goto(url);
      await expect(page.getByTestId('live-dashboard-status')).toHaveText(
        /Live updates connected/,
        { timeout: 20_000 },
      );
      const title = `Durable live update on ${route}`;
      await updateDashboardAnchor({ issue, title });
      await expect(page.getByText(title, { exact: false }).first()).toBeVisible(
        {
          timeout: 20_000,
        },
      );
      await expect(page).toHaveURL(
        new RegExp('repo=supersprinklesracing%2Fsprinkles'),
      );
      // Removal retains its timestamp even though the projection is gone.
      await updateDashboardAnchor({ issue, remove: true });
      await expect(page.getByText(title, { exact: false })).toHaveCount(0, {
        timeout: 20_000,
      });
    });
  }

  test('reconnect catches missed changes and shows a disconnected warning', async ({
    page,
  }) => {
    let first = true;
    let reconnectAllowed = false;
    await page.route('**/api/dashboard/stream', async (route) => {
      if (first) {
        first = false;
        // A bounded stream ending is a real EventSource EOF/error, unlike
        // setOffline which Chromium need not apply to an existing socket.
        await route.fulfill({
          contentType: 'text/event-stream',
          body: 'event: dashboard\ndata: {"state":"live","changed":false}\n\n',
        });
      } else if (reconnectAllowed) {
        await route.continue({
          headers: {
            ...route.request().headers(),
            'X-e2e-auth-user': 'e2e-agent-lcars-admin',
          },
        });
      } else await route.abort();
    });
    await page.goto('/inbox');
    await expect(page.getByTestId('live-dashboard-status')).toContainText(
      'Disconnected',
      { timeout: 20_000 },
    );
    await updateDashboardAnchor({
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      title: 'Changed while disconnected',
    });
    reconnectAllowed = true;
    await expect(
      page.getByText('Changed while disconnected', { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('live-dashboard-status')).toHaveText(
      /Live updates connected/,
    );
  });

  for (const { name, path } of [
    { name: 'Bridge queue line', path: '/' },
    { name: 'Agents occupancy', path: '/agents' },
  ]) {
    test(`a durable run outcome reaches the already-open ${name}`, async ({
      page,
    }) => {
      await page.goto(`${path}?repo=supersprinklesracing%2Fsprinkles`);
      await expect(page.getByTestId('live-dashboard-status')).toHaveText(
        /Live updates connected/,
        { timeout: 20_000 },
      );
      await expect(page.getByTestId('queue-lifecycle')).toHaveText(
        '2 queued · 0 claimed · 1 running',
      );
      await finishDashboardRun();
      await expect(page.getByTestId('queue-lifecycle')).toHaveText(
        '1 queued · 0 claimed · 1 running',
        { timeout: 20_000 },
      );
    });
  }

  test('preserves selected native reply text and focus while another durable decision changes', async ({
    page,
    request,
  }) => {
    expect(
      (
        await request.post('/api/e2e/seed', { data: { action: 'seed-inbox' } })
      ).ok(),
    ).toBe(true);
    const id = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
    const url = `/inbox?repo=supersprinklesracing%2Fsprinkles&item=work%3A${id}&sort=newest`;
    await page.goto(url);
    await expect(page.getByTestId('live-dashboard-status')).toHaveText(
      /Live updates connected/,
      { timeout: 20_000 },
    );
    const draft = page.getByRole('textbox', { name: 'Reply to the agent' });
    await draft.fill('Keep this unsent reply.');
    await updateDashboardAnchor({
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      title: 'A different decision changed',
    });
    await expect(
      page.getByText('A different decision changed', { exact: true }).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(draft).toHaveValue('Keep this unsent reply.');
    await expect(draft).toBeFocused();
    await expect(page).toHaveURL(url);
  });

  test('does not transfer a selected draft when another operator answers its decision', async ({
    baseURL,
    page,
    request,
  }) => {
    expect(
      (await request.post('/api/e2e/seed', { data: { action: 'reset' } })).ok(),
    ).toBe(true);
    expect(
      (
        await request.post('/api/e2e/seed', {
          data: { action: 'seed-inbox-only' },
        })
      ).ok(),
    ).toBe(true);
    await page.goto('/inbox');
    await expect(page.getByTestId('live-dashboard-status')).toHaveText(
      /Live updates connected/,
      { timeout: 20_000 },
    );
    // The list is full width until a decision is selected; open the first.
    await page
      .locator('.decision-row')
      .first()
      .getByRole('link')
      .first()
      .click();
    const draft = page.getByRole('textbox', { name: 'Reply to the agent' });
    await draft.fill('Do not transfer this to another decision.');
    const answered = await request.post(
      '/api/work/v1/items/01J5Z3K9QX8F0N2B4V6C8D1E3G/reply',
      {
        headers: workAdminHeaders(baseURL),
        data: { text: 'Another operator answered' },
      },
    );
    expect(answered.ok()).toBe(true);
    await expect(
      page.getByText(
        'The selected item left the queue. Your pending reply is preserved.',
      ),
    ).toBeVisible({ timeout: 20_000 });
    await expect(draft).toHaveValue(
      'Do not transfer this to another decision.',
    );
    await expect(draft).toBeFocused();
    await expect(
      page.getByRole('button', { name: 'Reply', exact: true }),
    ).toBeDisabled();
    await draft.fill('');
    await expect(
      page.getByText('Your pending reply is preserved.', { exact: false }),
    ).toHaveCount(0);
  });

  test('preserves the real GitHub reply editor across authoritative refreshes', async ({
    page,
  }) => {
    await page.goto('/inbox?repo=supersprinklesracing%2Fsprinkles');
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
      .getByRole('link')
      .click();
    await expect(page.getByTestId('live-dashboard-status')).toHaveText(
      /Live updates connected/,
      { timeout: 20_000 },
    );
    const selectedUrl = page.url();
    const identity = page.getByTestId('item-summary-identity');
    await expect(identity).toContainText(`#${E2E_ITEM_NUMBERS.humanNeeded}`);
    const draft = page.getByTestId('decision-detail').getByPlaceholder(/Reply/);
    await draft.fill('Keep this GitHub comment under its original identity.');
    await updateDashboardAnchor({
      issue: E2E_ITEM_NUMBERS.runFailed,
      title: 'Another GitHub decision changed live',
    });
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.runFailed}`),
    ).toContainText('Another GitHub decision changed live', {
      timeout: 20_000,
    });
    await expect(draft).toHaveValue(
      'Keep this GitHub comment under its original identity.',
    );
    await expect(draft).toBeFocused();
    await expect(identity).toContainText(`#${E2E_ITEM_NUMBERS.humanNeeded}`);
    await expect(page).toHaveURL(selectedUrl);
  });

  test('retains a removed GitHub draft and clears it before selecting another decision', async ({
    page,
  }) => {
    await page.goto('/inbox?repo=supersprinklesracing%2Fsprinkles');
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
      .getByRole('link')
      .click();
    await expect(page.getByTestId('live-dashboard-status')).toHaveText(
      /Live updates connected/,
      { timeout: 20_000 },
    );
    const selectedUrl = page.url();
    const detail = page.getByTestId('decision-detail');
    const draft = detail.getByPlaceholder(/Reply/);
    await draft.fill('Never transfer this GitHub draft.');
    await updateDashboardAnchor({
      issue: E2E_ITEM_NUMBERS.humanNeeded,
      remove: true,
    });
    await expect(
      page.getByText(
        'The selected item left the queue. Your pending reply is preserved.',
      ),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`),
    ).toHaveCount(0);
    await expect(page.getByTestId('item-summary-identity')).toContainText(
      `#${E2E_ITEM_NUMBERS.humanNeeded}`,
    );
    await expect(draft).toHaveValue('Never transfer this GitHub draft.');
    await expect(draft).toBeFocused();
    await expect(page).toHaveURL(selectedUrl);
    // An authorized plain comment remains possible on the original GitHub issue;
    // leaving this queue does not grant or require an agent dispatch.
    await expect(
      detail.getByRole('button', { name: 'Reply', exact: true }),
    ).toBeEnabled();
    await expect(
      detail.getByRole('button', { name: 'Reply & dispatch', exact: true }),
    ).toHaveCount(0);
    await draft.fill('');
    await expect(
      page.getByText('Your pending reply is preserved.', { exact: false }),
    ).toHaveCount(0);
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.runFailed}`)
      .getByRole('link')
      .click();
    await expect(page.getByTestId('item-summary-identity')).toContainText(
      `#${E2E_ITEM_NUMBERS.runFailed}`,
    );
    await detail.getByRole('button', { name: 'Reply…', exact: true }).click();
    await expect(detail.getByPlaceholder(/Reply/)).toHaveValue('');
    await expect(page).toHaveURL(/repo=supersprinklesracing%2Fsprinkles/);
  });

  test('denies stream access without the admin session', async ({
    request,
  }) => {
    const denied = await request.get('/api/dashboard/stream');
    expect(denied.status()).toBe(401);
    expect(denied.headers()['content-type']).not.toContain('text/event-stream');
  });
});
