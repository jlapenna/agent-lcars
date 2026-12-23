import { Page, test } from '@playwright/test';

/** Explicit admin identity for existing maintainer journeys. Operator tests
 * use non-admin identities or encrypted Auth.js cookies instead. */
// A GitHub-login-shaped identity, not a serialized profile: the console's
// strict Work admission records the authenticated actor in immutable Work.
// This header is admitted only by the non-Cloud-Run E2E adapter.
export const E2E_ADMIN_GITHUB_LOGIN = 'e2e-agent-lcars-admin';
export const E2E_ADMIN_HEADERS = {
  'X-e2e-auth-user': E2E_ADMIN_GITHUB_LOGIN,
};

export function useE2eAdminBeforeEach() {
  test.beforeEach(async ({ page }) => {
    await setE2eAdminUser(page);
  });
}

export async function setE2eAdminUser(page: Page) {
  // Send the synthetic identity directly. Routing every asset through
  // Playwright disables Chromium's HTTP cache even on repeat navigations.
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
}

/** Locates a seeded CLI session's row by its fixture id (see
 * `E2E_CLI_SESSION_IDS` in `seed.ts`). */
export function cliSessionRow(page: Page, id: string) {
  return page.getByTestId(`cli-session-${id}`);
}
