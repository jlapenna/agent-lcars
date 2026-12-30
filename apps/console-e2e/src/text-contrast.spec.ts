import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';

import { E2E_CLI_SESSION_IDS, usePopulatedFixtures } from './seed';
import { setE2eAdminUser } from './util/e2e-test-utils';
import { contrastFailures } from './util/text-contrast';

/**
 * Every visible text node must clear WCAG AA against the background actually
 * composited behind it.
 *
 * This is an e2e assertion because contrast is a property of the *rendered*
 * page, not of the stylesheet: a token can be correct and still lose to a
 * runtime-injected variable (#1836, #1843), and a colour can be legible on one
 * route's ground and illegible on another's tinted panel.
 *
 * It is also not judgeable by eye, which is why it went unnoticed for so long.
 * Before #1847 light mode failed on 373 nodes and nothing about the page
 * looked wrong — #f4f4f6 beside #eeeff2 reads as one colour, and a
 * browser-default link looks like a link.
 *
 * Two traps are handled in `contrastFailures` below and are the reason the
 * first two versions of this measurement reported numbers that were simply
 * false. Both are documented in design/DESIGN.md.
 */

const ROUTES = [
  { name: 'Bridge', path: '/' },
  { name: 'Inbox', path: '/inbox' },
  { name: 'Costs', path: '/costs' },
  { name: 'Work', path: '/work' },
  { name: 'Work items', path: '/work?view=items' },
  { name: 'Work reply', path: '/work/01J5Z3K9QX8F0N2B4V6C8D1E3G' },
  { name: 'Work edit', path: '/work/01J5Z3K9QX8F0N2B4V6C8D1E3G' },
  { name: 'Sessions', path: '/sessions' },
  { name: 'Session detail', path: `/sessions/${E2E_CLI_SESSION_IDS.live}` },
  { name: 'Shuttlebay', path: '/shuttlebay' },
  { name: 'Work create', path: '/work?view=items' },
] as const;

const SCHEMES = ['dark', 'light'] as const;

async function seedContrastRoute(request: APIRequestContext, name: string) {
  if (
    name === 'Work' ||
    name === 'Work items' ||
    name === 'Work edit' ||
    name === 'Work reply'
  ) {
    const seed = await request.post('/api/e2e/seed', {
      data: { action: 'seed-inbox' },
    });
    expect(seed.ok()).toBe(true);
  }
}

async function prepareContrastState(page: Page, name: string) {
  // Measure populated, resolved bodies and controls, not a transient
  // Suspense skeleton that happens to contain no failing text.
  if (name === 'Work') {
    await expect(page.getByRole('button', { name: 'New work' })).toBeVisible();
    await expect(
      page
        .getByRole('region', { name: 'Continue work' })
        .getByRole('link', { name: /Choose native decision storage/ }),
    ).toBeVisible();
    // Exercise the secondary links after a theme switch.
    await expect(
      page.getByRole('navigation', { name: 'Work pages' }),
    ).toBeVisible();
  } else if (name === 'Work items') {
    await expect(
      page.getByRole('link', {
        name: 'Choose native decision storage',
        exact: true,
      }),
    ).toBeVisible();
  } else if (name === 'Work edit') {
    await expect(
      page.getByRole('heading', {
        name: 'Choose native decision storage',
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(
      page.getByRole('textbox', { name: 'Title', exact: true }),
    ).toBeVisible();
  } else if (name === 'Work reply') {
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await page
      .getByPlaceholder('Reply to the agent...')
      .fill('Retain the audit trail.');
    await expect(
      page.getByRole('button', { name: 'Send reply', exact: true }),
    ).toBeEnabled();
  } else if (name === 'Inbox') {
    // Measure the toolbar controls and decision rows once they render.
    await expect(
      page.getByRole('combobox', { name: 'Repository', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { level: 2, name: 'Decision inbox' }),
    ).toBeVisible();
  } else if (name === 'Sessions') {
    await page
      .getByRole('button', { name: 'Expand No issue sessions' })
      .click();
    await expect(
      page.getByRole('link', { name: 'E2E fixture: live CLI session' }),
    ).toBeVisible();
  } else if (name === 'Session detail') {
    await expect(
      page
        .getByTestId('session-results')
        .getByRole('button', { name: 'Preview report.md' }),
    ).toBeVisible();
    await expect(page.getByTestId('session-plan-panel')).toBeVisible();
    // Session details is closed on arrival. Open it so its figures are
    // measured as rendered text in both schemes. The page can still be
    // settling its streamed content when the summary first appears, so open
    // it until it stays open.
    const details = page.getByTestId('session-details');
    await expect(async () => {
      if (!(await details.evaluate((node: HTMLDetailsElement) => node.open)))
        await details.getByText('Identity, usage and environment').click();
      await expect(details.getByText('Cost-weighted tokens')).toBeVisible({
        timeout: 1_000,
      });
    }).toPass();
  } else if (name === 'Shuttlebay') {
    await expect(
      page.getByTestId('arc-lane-e2e-fixture-runners'),
    ).toContainText('1 running · 1 idle');
  } else if (name === 'Work create') {
    await page.getByRole('button', { name: 'New work' }).click();
    await expect(
      page.getByRole('dialog').getByRole('heading', { name: 'New work' }),
    ).toBeVisible();
    await page
      .getByRole('dialog')
      .getByLabel('Description')
      .fill('Verify runner capacity');
  }
}

usePopulatedFixtures();

test.describe('text contrast @design-system', () => {
  for (const scheme of SCHEMES) {
    for (const route of ROUTES) {
      test(`${route.name} clears WCAG AA in ${scheme} mode`, async ({
        page,
        request,
      }) => {
        await seedContrastRoute(request, route.name);
        await setE2eAdminUser(page);
        await page.goto(route.path);
        await page.context().addCookies([
          {
            name: 'mantine-color-scheme',
            value: scheme,
            url: new URL(page.url()).origin,
          },
        ]);
        await page.emulateMedia({ colorScheme: scheme });
        await page.reload();

        // The scheme this case claims to test is the scheme it is in. Without
        // this a mis-scoped cookie makes every "light" case a second
        // dark-mode run that passes for the wrong reason.
        await expect(page.locator('html')).toHaveAttribute(
          'data-mantine-color-scheme',
          scheme,
        );

        await prepareContrastState(page, route.name);

        // Poll rather than sample once. A scheme flip repaints regions
        // independently, so a single read can catch the page mid-transition
        // with the previous scheme's ink over the new scheme's ground - a
        // real state, but not the one under test, and one that reports
        // spectacular ratios like 1.05:1. If the failures never clear this
        // still fails, and prints exactly what did not.
        // The default 5s poll timeout can be too short for hydration to
        // finish on a loaded runner (observed once on a dark-mode
        // case, then passed on rerun); a real contrast failure still fails
        // this assertion, just after the longer 15s window instead of 5s.
        await expect
          .poll(
            async () => {
              const failures = await contrastFailures(page);
              return failures.length === 0
                ? 'all text clears AA'
                : failures
                    .map(
                      (f) =>
                        `${f.ratio}:1 (needs ${f.required}) ${f.fontSize}px ` +
                        `${f.foreground} on ${f.background} — "${f.text}" .${f.selector}`,
                    )
                    .join('\n');
            },
            { message: 'text contrast never settled', timeout: 15_000 },
          )
          .toBe('all text clears AA');
      });
    }
  }
});
