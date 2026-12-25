import { expect, type Page, test } from '@playwright/test';

import { E2E_ISSUE_AGENT_SESSION_ID, usePopulatedFixtures } from './seed';
import { setE2eAdminUser } from './util/e2e-test-utils';

/**
 * The ways into and back out of the console that no destination journey
 * walks: the anonymous gate, the shared 404, the density preference that
 * rides a cookie into the first paint, and browser error forwarding. Each
 * depends on the production bundle's own proxy matcher, root layout or
 * not-found boundary, so only the served app can prove it.
 */
usePopulatedFixtures();

const SIGNED_IN_PAGES = [
  '/',
  '/inbox',
  '/agents',
  '/work',
  '/work/issues',
  '/work/jobs',
  '/work/jobs/credentials',
  '/work/schedules',
  '/work/workflows',
  '/work/performance',
  '/sessions',
  `/sessions/${E2E_ISSUE_AGENT_SESSION_ID}`,
  '/costs',
  '/shuttlebay',
  '/settings',
  '/task/supersprinklesracing/sprinkles/9001',
] as const;

const SESSION_ONLY_APIS = [
  '/api/dashboard/stream',
  '/api/runner-status/stream',
  '/api/console/shell-readouts',
  '/api/inbox-notifications',
  `/api/sessions/${E2E_ISSUE_AGENT_SESSION_ID}/transcript`,
] as const;

function signInButton(page: Page) {
  return page.getByRole('button', { name: 'Sign in with GitHub', exact: true });
}

test.describe('anonymous gate', () => {
  test('sends every console page to sign-in and answers no session API', async ({
    page,
  }) => {
    for (const path of SIGNED_IN_PAGES) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(307);
      const location = new URL(response.headers()['location'], response.url());
      // The gate carries nothing of the requested page into the redirect.
      expect(`${location.pathname}${location.search}`, path).toBe('/login');
    }

    for (const path of SESSION_ONLY_APIS) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(401);
      expect(await response.json(), path).toEqual({ error: 'Unauthorized' });
    }

    // A ledger export is a page-shaped download, not an /api route: it must
    // redirect rather than serve the CSV.
    const ledger = await page.request.get('/costs/export?days=7', {
      maxRedirects: 0,
    });
    expect(ledger.status()).toBe(307);
    expect(ledger.headers()['content-type'] ?? '').not.toContain('text/csv');

    await page.goto('/costs?days=7');
    await expect(page).toHaveURL('/login');
    await expect(signInButton(page)).toBeVisible();
    await expect(page.getByTestId('login-unauthorized')).toHaveCount(0);
    await expect(
      page.getByRole('navigation', { name: 'Console sections' }),
    ).toHaveCount(0);
  });

  test('explains a refused GitHub account and still offers sign-in', async ({
    page,
  }) => {
    await page.goto('/login?error=AccessDenied');
    await expect(page.getByTestId('login-unauthorized')).toHaveText(
      'That GitHub account isn’t authorized for this console. Sign in with an authorized account.',
    );
    await expect(signInButton(page)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Sign out', exact: true }),
    ).toHaveCount(0);

    // Any other Auth.js error keeps the plain sign-in form.
    await page.goto('/login?error=Configuration');
    await expect(signInButton(page)).toBeVisible();
    await expect(page.getByTestId('login-unauthorized')).toHaveCount(0);
  });
});

test.describe('shared not-found page', () => {
  for (const { name, path } of [
    { name: 'an unknown session', path: '/sessions/e2e-no-such-session' },
    {
      name: 'an unknown task',
      path: '/task/supersprinklesracing/sprinkles/987654321',
    },
    {
      name: 'a malformed task number',
      path: '/task/supersprinklesracing/sprinkles/not-a-number',
    },
    // Well-formed but absent: a malformed id is refused as invalid input
    // before any lookup, which is a different state from a missing item.
    {
      name: 'an unknown Work item',
      path: '/work/01J5Z3K9QX8F0N2B4V6C8D1E3Z',
    },
  ] as const) {
    test(`${name} keeps the console frame and a way back`, async ({ page }) => {
      await setE2eAdminUser(page);
      await page.goto(path);

      await expect(
        page.getByRole('heading', { name: 'Not found', level: 1 }),
      ).toBeVisible();
      await expect(
        page.getByRole('status').filter({ hasText: 'doesn’t exist' }),
      ).toBeVisible();
      // The address stays put: a missing resource is not redirected away.
      await expect(page).toHaveURL(path);

      // A missing resource belongs to no section, so the frame offers the
      // Diagnostics rail as the way back to live data.
      await page
        .getByRole('navigation', { name: 'Console sections' })
        .getByRole('link', { name: 'Costs' })
        .click();
      await expect(page).toHaveURL('/costs');
      await expect(
        page.getByRole('heading', { name: 'Not found', level: 1 }),
      ).toHaveCount(0);
      await expect(page.locator('.data-table').first()).toBeVisible();
    });
  }
});

test.describe('table density preference', () => {
  async function firstCellPadding(page: Page) {
    const cell = page.locator('.data-table:not([data-stack]) td').first();
    await expect(cell).toBeVisible();
    return cell.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).paddingTop),
    );
  }

  test('compact tables follow the operator across pages and reloads until switched back', async ({
    page,
  }) => {
    await setE2eAdminUser(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    const html = page.locator('html');

    await page.goto('/costs');
    await expect(html).not.toHaveAttribute('data-density', 'compact');
    const comfortable = await firstCellPadding(page);

    await page.goto('/settings');
    await page
      .getByRole('button', { name: 'Switch to compact table density' })
      .click();
    await expect(html).toHaveAttribute('data-density', 'compact');
    await expect(
      page.getByRole('button', { name: 'Switch to comfortable table density' }),
    ).toBeVisible();

    // A fresh document applies the saved preference before the app hydrates:
    // the attribute is already set when the response's own markup is parsed.
    await page.goto('/costs', { waitUntil: 'commit' });
    await expect(html).toHaveAttribute('data-density', 'compact');
    const compact = await firstCellPadding(page);
    expect(compact).toBeLessThan(comfortable);

    await page.reload();
    await expect(html).toHaveAttribute('data-density', 'compact');
    expect(await firstCellPadding(page)).toBe(compact);

    await page.goto('/settings');
    await page
      .getByRole('button', { name: 'Switch to comfortable table density' })
      .click();
    await expect(html).not.toHaveAttribute('data-density', 'compact');
    await page.goto('/costs');
    await expect(html).not.toHaveAttribute('data-density', 'compact');
    expect(await firstCellPadding(page)).toBe(comfortable);
  });
});

test.describe('browser error forwarding', () => {
  interface ForwardedError {
    source?: string;
    message?: string;
    stack?: string;
    url?: string;
  }

  async function forwarded(page: Page, marker: string, raise: () => void) {
    const request = page.waitForRequest((candidate) => {
      if (!candidate.url().endsWith('/api/logs/error')) return false;
      const body = candidate.postDataJSON() as ForwardedError | null;
      return body?.message?.includes(marker) === true;
    });
    await page.evaluate(raise);
    const sent = await request;
    const response = await sent.response();
    return {
      body: sent.postDataJSON() as ForwardedError,
      status: response?.status(),
      reply: (await response?.json()) as unknown,
    };
  }

  // The sign-in page is where a visitor has no session, so it also proves
  // the report is not turned away by the gate it sits behind.
  test('reports uncaught errors and rejections from the sign-in page', async ({
    page,
  }) => {
    await page.goto('/login');
    await expect(signInButton(page)).toBeVisible();
    await page.waitForFunction(
      () =>
        (window as { __ERROR_REPORTER_INSTALLED__?: boolean })
          .__ERROR_REPORTER_INSTALLED__ === true,
    );

    const thrown = await forwarded(page, 'e2e-uncaught-marker', () => {
      setTimeout(() => {
        throw new Error('e2e-uncaught-marker');
      }, 0);
    });
    expect(thrown.status).toBe(200);
    expect(thrown.reply).toEqual({ success: true });
    expect(thrown.body.source).toBe('window.onerror');
    expect(thrown.body.stack).toContain('e2e-uncaught-marker');
    expect(new URL(thrown.body.url ?? '').pathname).toBe('/login');

    const rejected = await forwarded(page, 'e2e-rejection-marker', () => {
      void Promise.reject(new Error('e2e-rejection-marker'));
    });
    expect(rejected.status).toBe(200);
    expect(rejected.reply).toEqual({ success: true });
    expect(rejected.body.source).toBe('unhandledrejection');
    expect(rejected.body.message).toBe('e2e-rejection-marker');
  });
});
