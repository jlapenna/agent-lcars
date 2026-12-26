import {
  type APIRequestContext,
  expect,
  type Locator,
  test,
} from '@playwright/test';

import { E2E_CLI_SESSION_IDS, useCliSessionFixtures } from './seed';
import { clearSnoozeFixtures } from './util/decision-snooze-seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

const SESSION = E2E_CLI_SESSION_IDS.idle;
const TITLE = 'E2E fixture: idle CLI session';
const SELECTED = `/inbox?item=${encodeURIComponent(`session:${SESSION}`)}`;

/** What the session's host reports, as its events agent would. */
async function report(
  request: APIRequestContext,
  attention: 'blocked' | 'none',
) {
  const reported = await request.post('/api/e2e/seed', {
    data: { action: 'session-attention', attention },
  });
  expect(reported.ok()).toBe(true);
}

useE2eAdminBeforeEach();
useCliSessionFixtures();

test.beforeEach(clearSnoozeFixtures);

test.afterEach(clearSnoozeFixtures);

test.describe('local sessions that need their operator', () => {
  test('lists a session blocked on a dialog, opens its preview and leaves when its host clears it', async ({
    page,
    request,
  }) => {
    await page.goto('/inbox');
    const row = page.getByTestId(`queue-row-session-${SESSION}`);
    await expect(row).toHaveCount(0);

    await report(request, 'blocked');
    await page.goto('/inbox');
    await expect(row).toContainText('Session blocked');
    await expect(row).toContainText(TITLE);
    await expect(row).toContainText('e2e-fixture-host-2');

    await row.getByRole('link').click();
    await expect(page).toHaveURL(SELECTED);
    const detail = page.getByTestId(`session-attention-${SESSION}`);
    await expect(detail).toContainText(TITLE);
    await expect(detail).toContainText(
      'terminal on e2e-fixture-host-2 shows an approval',
    );
    await expect(
      detail.getByRole('link', { name: 'Open session' }),
    ).toHaveAttribute('href', `/sessions/${SESSION}`);
    // With more rows than fit, the list's header keeps its height and the
    // rows scroll below it.
    await page.getByTestId('decision-rows').evaluate((rows) => {
      const first = rows.firstElementChild;
      for (let i = 0; first && i < 20; i++) rows.append(first.cloneNode(true));
    });
    const header = page.locator('.decision-queue__list-header');
    expect(
      await header.evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeLessThanOrEqual(0);

    // A dialog takes a choice, so it is answered in its terminal.
    await expect(detail.getByRole('button', { name: 'Reply' })).toHaveCount(0);

    await report(request, 'none');
    await page.goto('/inbox');
    await expect(row).toHaveCount(0);
  });

  test('shows a dialog as Session blocked and snoozes that one wait', async ({
    page,
    request,
  }) => {
    await report(request, 'blocked');
    await page.goto('/inbox');
    const row = page.getByTestId(`queue-row-session-${SESSION}`);
    await expect(row).toContainText('Session blocked');

    await row.getByRole('button', { name: `Snooze ${TITLE}` }).click();
    await page
      .getByRole('dialog', { name: 'Snooze decision' })
      .getByRole('button', { name: '15 minutes', exact: true })
      .click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText('Snoozed (1)', { exact: true })).toBeVisible();

    // Its next wait is a new one: the snooze does not cover it.
    await report(request, 'none');
    await report(request, 'blocked');
    await page.goto('/inbox');
    await expect(row).toContainText('Session blocked');
  });

  test('fits a phone: the row and its preview stay inside the viewport', async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width: 412, height: 915 });
    await report(request, 'blocked');
    await page.goto('/inbox');
    const row = page.getByTestId(`queue-row-session-${SESSION}`);
    await expect(row).toBeVisible();

    // Open and Snooze are one line of actions: Snooze does not pin to the
    // row's top edge while Open sits at its middle. Polled, since neither
    // has a box until the streamed row is swapped in and hydrated.
    const middle = async (action: Locator) => {
      const box = await action.boundingBox();
      return box ? box.y + box.height / 2 : Number.NaN;
    };
    const open = row.locator('.decision-row__respond');
    const snooze = row.getByRole('button', { name: `Snooze ${TITLE}` });
    await expect
      .poll(async () => Math.abs((await middle(open)) - (await middle(snooze))))
      .toBeLessThanOrEqual(1);

    const overflow = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
    expect(await overflow()).toBeLessThanOrEqual(0);
    await testInfo.attach('inbox-session-row-phone', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });

    await row.getByRole('link').click();
    const detail = page.getByTestId(`session-attention-${SESSION}`);
    await expect(detail).toBeVisible();
    await expect(
      detail.getByRole('link', { name: 'Open session' }),
    ).toBeInViewport();
    expect(await overflow()).toBeLessThanOrEqual(0);
    await testInfo.attach('inbox-session-detail-phone', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });

    await page.setViewportSize({ width: 320, height: 720 });
    const label = detail
      .getByRole('button', { name: 'Snooze' })
      .locator('.mantine-Button-label');
    expect(
      await label.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(0);
  });
});
