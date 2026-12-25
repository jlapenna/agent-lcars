import { type APIRequestContext, expect, test } from '@playwright/test';

import { E2E_CLI_SESSION_IDS, useCliSessionFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

const SESSION = E2E_CLI_SESSION_IDS.idle;
const HOST = 'e2e-fixture-host-2';

async function seed(request: APIRequestContext, data: Record<string, unknown>) {
  const seeded = await request.post('/api/e2e/seed', { data });
  expect(seeded.ok()).toBe(true);
}

/** A message an admin sent, and what its host reported, as its events agent
 * would. */
const message = (
  request: APIRequestContext,
  text: string,
  outcome: string,
  reason?: string,
) => seed(request, { action: 'session-message', text, outcome, reason });

useE2eAdminBeforeEach();
useCliSessionFixtures();

test.describe('messaging a local session', () => {
  test('lists what was sent to a session and what became of it, on a phone', async ({
    page,
    request,
  }, testInfo) => {
    await page.setViewportSize({ width: 412, height: 915 });
    await message(request, 'Rebase onto main, then push.', 'delivered');
    await message(request, 'Are you there?', 'refused');
    await message(request, 'One more.', 'undeliverable', 'terminal-gone');

    await page.goto(`/sessions/${SESSION}`);
    const panel = page.getByTestId('session-messages');
    await expect(
      panel.getByRole('button', { name: 'Message session' }),
    ).toBeEnabled();
    const rows = panel.getByTestId('session-message');
    await expect(rows).toHaveCount(3);
    // Newest first.
    await expect(rows.nth(0)).toContainText('One more.');
    await expect(rows.nth(0)).toContainText(
      'Not typed: its terminal has closed',
    );
    await expect(rows.nth(1)).toContainText(
      `Messages are off on ${HOST}. Turn them on there with: lcars session messages on`,
    );
    await expect(rows.nth(2)).toContainText('Rebase onto main, then push.');
    await expect(rows.nth(2)).toContainText('Typed into the session');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await testInfo.attach('session-messages-phone', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  });

  test('offers no message control on an ended session', async ({ page }) => {
    await page.goto(`/sessions/${E2E_CLI_SESSION_IDS.ended}`);
    await expect(page.getByTestId('session-header')).toBeVisible();
    await expect(page.getByTestId('session-messages')).toHaveCount(0);
  });

  test('refuses a sender who is not on the current admin list, and keeps the draft', async ({
    page,
  }) => {
    // The hermetic admin holds an admin session, but the deployment's admin
    // list names someone else: the send checks the list as it is now.
    await page.goto(`/sessions/${SESSION}`);
    const panel = page.getByTestId('session-messages');
    await panel.getByRole('button', { name: 'Message session' }).click();
    const dialog = page.getByRole('dialog', { name: 'Message session' });
    await expect(dialog).toContainText(
      `${HOST} types this into the session's terminal as its next turn.`,
    );
    await dialog.getByRole('textbox').fill('Stop and report.');
    await dialog.getByRole('button', { name: 'Send' }).click();
    await expect(dialog.getByTestId('session-message-error')).toHaveText(
      'The message could not be sent.',
    );
    await expect(dialog.getByRole('textbox')).toHaveValue('Stop and report.');

    await page.reload();
    await expect(page.getByTestId('session-message')).toHaveCount(0);
  });

  test('offers Reply on a waiting session in the Inbox, and not on a blocked one', async ({
    page,
    request,
  }) => {
    const selected = `/inbox?item=${encodeURIComponent(`session:${SESSION}`)}`;
    await seed(request, { action: 'session-attention', attention: 'waiting' });
    await page.goto(selected);
    const detail = page.getByTestId(`session-attention-${SESSION}`);
    await detail.getByRole('button', { name: 'Reply' }).click();
    const dialog = page.getByRole('dialog', { name: 'Reply' });
    await expect(dialog.getByRole('textbox')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    await seed(request, { action: 'session-attention', attention: 'blocked' });
    await page.goto(selected);
    await expect(
      detail.getByRole('link', { name: 'Open session' }),
    ).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Reply' })).toHaveCount(0);
  });
});
