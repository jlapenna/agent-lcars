import type { Locator, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

import { resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  E2E_FIXTURE_REPOSITORY,
  FOLLOW_UP_WORK_TITLE,
  INTERNAL_WORK_TITLE,
  SCHEDULED_JOB_TITLE,
  seedInternalWork,
  seedScheduledWork,
  seedWorkPagination,
} from './util/orchestrator-seed';

// Trace is a worker option, so keep this at file scope (as in Inbox actions).
// The original clear-link stalls lost their first-attempt trace (#2239).
test.use({ trace: 'retain-on-failure' });

useE2eAdminBeforeEach();

test.beforeEach(async ({ request }) => {
  await resetCliSessions();
  expect(
    (
      await request.post('/api/e2e/seed', {
        data: { action: 'seed-inbox-only' },
      })
    ).ok(),
  ).toBe(true);
});

test.afterAll(async () => {
  await resetCliSessions();
});

test('Work filters and cursors reach 205 items and an older park at 320px', async ({
  page,
}) => {
  await seedWorkPagination();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/work?view=items');
  // Open the compact Work navigation before using its page links on a phone.
  const workPages = page.getByRole('navigation', { name: 'Work pages' });
  const workPagesToggle = workPages.getByRole('button', {
    name: 'Work pages · Items',
  });
  await expect(workPagesToggle).toHaveAttribute('aria-expanded', 'false');
  await workPagesToggle.click();
  await expect(
    page
      .getByRole('navigation', { name: 'Work pages' })
      .getByRole('link', { name: 'Schedules', exact: true }),
  ).toBeVisible();
  await workPagesToggle.click();
  await expect(workPagesToggle).toHaveAttribute('aria-expanded', 'false');
  // Toolbar selects submit on change and carry the typed principal with them;
  // principal sits behind More filters so the band stays one row.
  // Phones fold the selects and More filters behind the Filters toggle.
  await openToolbarFilters(page);
  const moreFilters = page.locator('summary', { hasText: /^More filters/ });
  await moreFilters.click();
  await page
    .getByLabel('Principal', { exact: true })
    .fill('user:pagination-fixture');
  await page
    .getByLabel('Repository', { exact: true })
    .selectOption(E2E_FIXTURE_REPOSITORY);
  // A native form submission commits its URL before the streamed cards arrive.
  await page.waitForURL(/principal=user%3Apagination-fixture/);
  const links = page
    .getByTestId('work-cards')
    .getByRole('link', { name: /^Pagination fixture / });
  await expect(links).toHaveCount(199); // the existing native fixture occupies one raw slot
  // A full screenful of matches stops the scan at the first store page.
  await expect(page.getByTestId('work-scan-extent')).toHaveText(
    'Searched up to 200 native tasks; older work continues on the next page.',
  );
  const first = await links.allTextContents();
  await page.getByRole('link', { name: 'Search older work' }).click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(page).toHaveURL(/repo=supersprinklesracing%2Fsprinkles/);
  await expect(page.getByLabel('Principal', { exact: true })).toHaveValue(
    'user:pagination-fixture',
  );
  await expect(
    page.getByRole('status', { name: 'Loading', exact: true }),
  ).toHaveCount(0);
  await expect(links).toHaveCount(6);
  const second = await links.allTextContents();
  expect(new Set([...first, ...second]).size).toBe(205);
  expect([...first, ...second].sort()).toEqual(
    Array.from({ length: 205 }, (_, i) => `Pagination fixture ${i + 1}`).sort(),
  );
  await page.reload();
  await expect(links).toHaveCount(6);
  await openToolbarFilters(page);
  await moreFilters.click();
  await page.getByLabel('State', { exact: true }).selectOption('parked');
  await page.waitForURL((url) => url.searchParams.get('state') === 'parked');
  await expect(page).not.toHaveURL(/cursor=/);
  // The newest store page holds no parked fixture; the view reads on to the
  // older page that does instead of showing an empty page (#1546).
  await expect(links).toHaveText(['Pagination fixture 1']);
  await expect(page.getByTestId('work-scan-extent')).toHaveText(
    'Searched 2 pages of up to 200 native tasks, through the oldest.',
  );
  await expect(
    page.getByRole('link', { name: 'Search older work' }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  // Stopped work is read by its stored sort key (#3566), so a park older than
  // the newest 200 tasks is on Work's first stopped-work page, not behind a
  // cursor.
  await page.goto(
    `/work?view=items&repo=${encodeURIComponent(E2E_FIXTURE_REPOSITORY)}`,
  );
  await expect(page.getByTestId('parked-work-panel')).toContainText(
    'Pagination fixture 1',
  );
});

test('Work stopped cursor survives preview, history and reload', async ({
  page,
}) => {
  // The first test covers the park beyond 200 tasks. Replaying its cursor
  // only needs the same parked row, not a full queue on every navigation.
  await seedWorkPagination(1);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/work?cursor=invalid');
  await expect(
    page
      .getByRole('region', { name: 'Work items', exact: true })
      .getByRole('alert'),
  ).toContainText('Invalid Work filters or cursor');
  await page.getByRole('link', { name: 'Reset filters', exact: true }).click();
  await expect(page.getByLabel('State', { exact: true })).toHaveValue('');

  // A later page starts after its cursor: one just newer than the park (seeded
  // at 00:00:01) still lists it, and selecting the row keeps the cursor.
  const afterPark = JSON.stringify({
    updatedAt: '2000-01-01T00:00:02.000Z',
    taskKey: 'work:00000000000000000000000002',
  });
  await page.goto(
    `/work?repo=${encodeURIComponent(E2E_FIXTURE_REPOSITORY)}&stoppedCursor=${encodeURIComponent(afterPark)}`,
  );
  await expect(page.getByTestId('parked-work-panel')).toContainText(
    'Pagination fixture 1',
  );
  await page.reload();
  await expect(page.getByTestId('parked-work-panel')).toContainText(
    'Pagination fixture 1',
  );
  const stoppedPageUrl = page.url();
  const stoppedCursor = new URL(stoppedPageUrl).searchParams.get(
    'stoppedCursor',
  );
  const olderRow = page
    .getByTestId('parked-work-panel')
    .getByRole('link', { name: 'Pagination fixture 1', exact: true });
  // Phones retain the canonical full-detail link; desktop selects the pane.
  await expect(olderRow).toHaveAttribute(
    'href',
    '/work/00000000000000000000000001',
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(olderRow).toHaveAttribute('href', /sel=parked/);
  await olderRow.click();
  await page.waitForURL(/sel=parked/);
  await expect(page.getByTestId('bridge-detail')).toContainText(
    'Pagination fixture 1',
  );
  await expect(
    page
      .getByTestId('bridge-detail')
      .getByTestId('item-summary')
      .getByRole('link')
      .first(),
  ).toHaveAttribute('href', '/work/00000000000000000000000001');
  const selectedUrl = page.url();
  expect(new URL(selectedUrl).searchParams.get('stoppedCursor')).toBe(
    stoppedCursor,
  );
  expect(new URL(selectedUrl).searchParams.get('repo')).toBe(
    E2E_FIXTURE_REPOSITORY,
  );
  await page.getByRole('link', { name: '← Stopped work', exact: true }).click();
  await expect(page).toHaveURL(stoppedPageUrl);
  await expect(olderRow).toBeVisible();
  // With nothing selected Work renders no stopped-work preview at all.
  await expect(page.getByTestId('bridge-detail')).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(selectedUrl);
  await expect(page.getByTestId('bridge-detail')).toContainText(
    'Pagination fixture 1',
  );
  await page.goForward();
  await expect(page).toHaveURL(stoppedPageUrl);
  await page.reload();
  await expect(olderRow).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/work?stoppedCursor=invalid');
  await expect(
    page.getByTestId('parked-work-panel').getByRole('alert'),
  ).toContainText('Could not load stopped work');
  await page
    .getByRole('link', { name: 'Reset stopped-work page', exact: true })
    .click();
  await expect(page).not.toHaveURL(/stoppedCursor=/);
  await page.route('**/*', (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        'X-e2e-auth-user': 'ungranted-admin',
      },
    }),
  );
  await page.goto('/work?principal=user%3Apagination-fixture');
  await expect(
    page.getByText('Your GitHub login has no work grant.'),
  ).toBeVisible();
  // An admin still filters the admin-only stopped and claimed-idle work;
  // only the Work grant opens new work.
  await expect(
    page.getByRole('search', { name: 'Filters', exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: 'New work', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: /^Pagination fixture / }),
  ).toHaveCount(0);
});

test('Work keeps a preview through a filter change and hides its sections under event activity', async ({
  page,
}) => {
  await seedWorkPagination();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(
    `/work?repo=${encodeURIComponent(E2E_FIXTURE_REPOSITORY)}&sel=parked%3Awork%3A00000000000000000000000001`,
  );
  const filters = page.getByRole('search', { name: 'Filters', exact: true });
  await expect(filters.locator('input[type="hidden"][name="sel"]')).toHaveValue(
    'parked:work:00000000000000000000000001',
  );
  await expect(page.getByTestId('parked-work-panel')).toContainText(
    'Pagination fixture 1',
  );
  // Bridge's "Event-driven work →" link: an events-only list, without the
  // stopped and claimed-idle sections it cannot narrow.
  await page.goto(
    `/work?repo=${encodeURIComponent(E2E_FIXTURE_REPOSITORY)}&activity=events`,
  );
  await expect(page.getByRole('search', { name: 'Filters' })).toBeVisible();
  await expect(page.getByTestId('parked-work-panel')).toHaveCount(0);
  await expect(page.getByTestId('work-claimed-idle')).toHaveCount(0);
});

test('Work Items hides internal work until All work is chosen', async ({
  page,
}) => {
  await seedInternalWork();
  await seedScheduledWork();
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto('/work?view=items');
  const cards = page.getByTestId('work-cards');
  const summary = cards.getByRole('link', { name: INTERNAL_WORK_TITLE });
  const followUp = cards.getByRole('link', { name: FOLLOW_UP_WORK_TITLE });
  // A developer's scheduled job is never internal.
  const scheduled = cards.getByRole('link', { name: SCHEDULED_JOB_TITLE });
  const hidden = page.getByTestId('work-internal-hidden');
  await expect(hidden).toContainText('2 internal items hidden.');
  await expect(scheduled).toBeVisible();
  await expect(summary).toHaveCount(0);
  await expect(followUp).toHaveCount(0);
  await hidden.getByRole('link', { name: 'Show all work' }).click();
  await expect(page).toHaveURL('/work?activity=all');
  await expect(summary).toBeVisible();
  await expect(followUp).toBeVisible();
  await expect(scheduled).toBeVisible();
  await expect(hidden).toHaveCount(0);
  await openToolbarFilters(page);
  const activity = page.getByLabel('Activity', { exact: true });
  await expect(activity).toHaveValue('all');
  await activity.selectOption({ label: 'Hide internal work' });
  await page.waitForURL((url) => !url.searchParams.get('activity'));
  await expect(hidden).toContainText('2 internal items hidden.');
  await expect(scheduled).toBeVisible();
  await expect(summary).toHaveCount(0);
  await expect(followUp).toHaveCount(0);
});

/** The Inbox's repository select is in its toolbar band, which streams in
 * with the decision queue; wait for it rather than sampling once. */
async function revealInboxRepositoryFilter(page: Page) {
  if (new URL(page.url()).pathname !== '/inbox') return;
  // Phones fold the Inbox's selects behind its Filters toggle; the selects
  // act only once hydrated.
  const toolbar = page.locator('.decision-toolbar').filter({ visible: true });
  await expect(toolbar).toHaveAttribute('data-hydrated', '');
  await openFold(toolbar);
  await expect(
    page.getByRole('combobox', { name: 'Repository', exact: true }),
  ).toBeVisible();
}

async function clearRepository(
  page: Page,
  destination: string,
  expectClearedControls: (page: Page) => Promise<void>,
) {
  const pathname = new URL(page.url()).pathname;
  const clear = page.getByRole('link', {
    name: 'Clear repository',
    exact: true,
  });
  await expect(clear).toHaveAttribute('href', pathname);

  await test.step(`Clear repository on ${destination}: click and navigation`, async () => {
    // Keep Playwright's real click/actionability and default navigation wait.
    // A finite 15s action bound fails fast inside the unchanged 90s test
    // deadline, without accepting a missing click or bypassing a wait.
    await clear.click({ timeout: 15_000 });
  });

  await test.step(`Clear repository on ${destination}: resolved route`, async () => {
    await expect(page).toHaveURL(
      (url) => url.pathname === pathname && !url.searchParams.has('repo'),
    );
    await revealInboxRepositoryFilter(page);
    await expectClearedControls(page);
    await expect(
      page.getByRole('status', { name: 'Loading', exact: true }),
    ).toHaveCount(0);
  });
}

async function expectNoBridgeRepositoryForm(page: Page) {
  await expect(
    page.getByRole('combobox', { name: 'Repository', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Apply repository', exact: true }),
  ).toHaveCount(0);
}

async function expectSelectedRepositoryForm(page: Page) {
  await openToolbarFilters(page);
  await expect(
    page.getByRole('combobox', { name: 'Repository', exact: true }),
  ).toHaveValue(E2E_FIXTURE_REPOSITORY);
}

async function expectClearedRepositoryForm(page: Page) {
  await openToolbarFilters(page);
  await expect(
    page.getByRole('combobox', { name: 'Repository', exact: true }),
  ).toHaveValue('');
}

async function selectBridgeRepositoryLink(page: Page) {
  await expectNoBridgeRepositoryForm(page);
  await page.goto(`/?${new URLSearchParams({ repo: E2E_FIXTURE_REPOSITORY })}`);
}

/** Phones fold a workspace toolbar's selects behind its Filters toggle. */
async function openToolbarFilters(page: Page) {
  // The Inbox draws its own toolbar; revealInboxRepositoryFilter opens its
  // fold.
  if (new URL(page.url()).pathname === '/inbox') return;
  // Wait for the toolbar to stream in and hydrate: its selects submit on
  // change from then. Checking for the form before it arrives would skip the
  // toggle and leave the select folded.
  const form = page.getByRole('search', { name: 'Filters' });
  await expect(form).toHaveAttribute('data-hydrated', '');
  await openFold(form);
}

/** Opens a phone toolbar's fold. Its checkbox is drawn by its label, which
 * takes the tap; desktops draw no toggle and fold nothing. */
async function openFold(toolbar: Locator) {
  const toggle = toolbar.locator('label.console-toolbar__toggle');
  if (
    (await toggle.isVisible()) &&
    !(await toggle.getByRole('checkbox').isChecked())
  ) {
    await toggle.click();
    await expect(toggle.getByRole('checkbox')).toBeChecked();
  }
}

async function selectRepositoryForm(page: Page) {
  await revealInboxRepositoryFilter(page);
  await openToolbarFilters(page);
  await page
    .getByRole('combobox', { name: 'Repository', exact: true })
    .selectOption(E2E_FIXTURE_REPOSITORY);
  await revealInboxRepositoryFilter(page);
  await expectSelectedRepositoryForm(page);
}

test('repository selection and clearing remain reachable on phones across Bridge and Inbox', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  for (const journey of [
    {
      route: '/',
      destination: 'Inbox',
      destinationPath: '/inbox',
      select: selectBridgeRepositoryLink,
      expectSelected: expectSelectedRepositoryForm,
      expectCleared: expectClearedRepositoryForm,
    },
    {
      route: '/inbox',
      destination: 'Bridge',
      destinationPath: '/',
      select: selectRepositoryForm,
      expectSelected: expectNoBridgeRepositoryForm,
      expectCleared: expectNoBridgeRepositoryForm,
    },
  ]) {
    const { route, destination, destinationPath } = journey;
    await page.goto(route);
    await journey.select(page);
    await expect(page).toHaveURL(/repo=supersprinklesracing%2Fsprinkles/);
    await expect(
      page.getByRole('link', { name: 'Clear repository', exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    // The phone utility menu must carry scope to the next destination.
    await page
      .getByRole('button', { name: 'More console options', exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: destination, exact: true })
      .click();
    // The source URL already has this repository. Wait for the destination,
    // then query its accessible control: Cache Components keeps the previous
    // route's selector in a hidden Activity subtree (#503, #2239).
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === destinationPath &&
        url.searchParams.get('repo') === E2E_FIXTURE_REPOSITORY,
    );
    await revealInboxRepositoryFilter(page);
    await journey.expectSelected(page);
    await expect(
      page.getByRole('status', { name: 'Loading', exact: true }),
    ).toHaveCount(0);
    await clearRepository(page, destination, journey.expectCleared);
  }
});
