import { expect, type Page, test } from '@playwright/test';

import {
  E2E_ISSUE_AGENT_SESSION_ID,
  E2E_ITEM_NUMBERS,
  usePopulatedFixtures,
} from './seed';
import { setE2eAdminUser } from './util/e2e-test-utils';

const PHONE_VIEWPORTS = [
  { width: 320, height: 720 },
  { width: 390, height: 844 },
] as const;
const TABLET_VIEWPORT = { width: 768, height: 1024 } as const;
/* 1024px is where the full desktop destination rail first appears. It is also
   an extremely ordinary laptop and iPad-landscape width, and the header
   overflowed it horizontally on five of seven routes for as long as the rail
   used a fixed per-destination width table (#1830). The phone and tablet
   cases above never saw it, and neither did the 1280px default viewport: the
   bug lived in the gap between them. */
const DESKTOP_VIEWPORTS = [
  { width: 768, height: 1024 },
  { width: 820, height: 900 },
  { width: 1024, height: 800 },
  { width: 1280, height: 900 },
] as const;
const AUTHENTICATED_VIEWS = [
  { name: 'Bridge', path: '/', current: 'deck', overflowMenu: true },
  {
    name: 'selected inbox item',
    path: `/inbox?item=supersprinklesracing%2Fsprinkles%23${E2E_ITEM_NUMBERS.humanNeeded}`,
    current: 'inbox',
    overflowMenu: true,
  },
  {
    name: 'Shuttlebay',
    path: '/shuttlebay',
    current: 'shuttlebay',
    overflowMenu: true,
  },
  { name: 'Agents', path: '/agents', current: 'agents', overflowMenu: true },
  { name: 'Work', path: '/work', current: 'work', overflowMenu: true },
  {
    name: 'Work jobs',
    path: '/work/jobs',
    current: 'work',
    overflowMenu: true,
  },
  {
    name: 'sessions by issue',
    path: '/sessions',
    current: 'sessions',
    overflowMenu: true,
  },
  {
    name: 'sessions flat',
    path: '/sessions?view=flat',
    current: 'sessions',
    overflowMenu: true,
  },
  {
    name: 'session detail',
    path: `/sessions/${E2E_ISSUE_AGENT_SESSION_ID}`,
    current: 'sessions',
    overflowMenu: true,
  },
  { name: 'Costs', path: '/costs', current: 'costs', overflowMenu: true },
  {
    name: 'Artifacts',
    path: '/artifacts',
    current: 'artifacts',
    overflowMenu: true,
  },
  {
    name: 'Settings',
    path: '/settings',
    current: 'settings',
    overflowMenu: true,
  },
  {
    name: 'task detail',
    path: `/task/supersprinklesracing/sprinkles/${E2E_ITEM_NUMBERS.humanNeeded}`,
    current: 'work',
    overflowMenu: true,
  },
  // The shared 404 is a message state: its nav rail is the way back, and it
  // renders no command cluster at all.
  {
    name: 'not found',
    path: '/not-a-console-route',
    current: 'deck',
    overflowMenu: false,
  },
] as const;

async function expectOneSharedMobileHeader(page: Page, current: string) {
  const header = page.locator(
    `.console-header[data-current="${current}"]:not([data-streaming-fallback])`,
  );
  await expect(header).toHaveCount(1);
  await expect(header).toBeVisible();
  await expect(header.locator('.lcars-header')).toHaveCount(1);
  await expect(header.locator('.lcars-header-title')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(header.locator('.lcars-header-bar')).toHaveCount(1);
  await expect(header.locator('.lcars-command-row')).toHaveCount(1);
  await expect(
    header.locator('nav[aria-label="Console sections"]'),
  ).toHaveCount(1);

  // Protect the reported overlap in the shared shell on every route. These
  // bounds exercise the browser's actual layout, including nested utilities.
  const geometry = await header.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const arm = parseFloat(
      getComputedStyle(element).getPropertyValue('--lcars-elbow-arm'),
    );
    const controls = Array.from(element.querySelectorAll('a, button'))
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0);
    return {
      outsideFrame: controls.some(
        (box) =>
          box.top < bounds.top + arm + 4 ||
          box.bottom > bounds.bottom - 4 ||
          box.left < bounds.left ||
          box.right > bounds.right,
      ),
      clippedText: Array.from(
        element.querySelectorAll(
          '.lcars-header-title, .console-live-status--compact',
        ),
      )
        .filter((node) => node.getBoundingClientRect().width > 0)
        .some((node) => node.scrollWidth > node.clientWidth + 1),
      overlapping: controls.some((box, index) =>
        controls
          .slice(index + 1)
          .some(
            (other) =>
              box.left < other.right &&
              box.right > other.left &&
              box.top < other.bottom &&
              box.bottom > other.top,
          ),
      ),
    };
  });
  // The header's commands and the avatar read as one row of equal blocks.
  const blocks = await header
    .locator('.lcars-command-utilities')
    .locator('button, .console-identity__avatar')
    .evaluateAll((elements) =>
      elements
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0)
        .map((box) => `${Math.round(box.height)}@${Math.round(box.top)}`),
    );
  expect(new Set(blocks).size, blocks.join(' ')).toBeLessThanOrEqual(1);
  // Below 64em that shared height is the touch target.
  if ((page.viewportSize()?.width ?? 0) < 1024) {
    for (const block of blocks) expect(parseInt(block, 10)).toBe(44);
  }

  expect(geometry.outsideFrame).toBe(false);
  expect(
    geometry.clippedText,
    'The full title and freshness must remain readable',
  ).toBe(false);
  expect(geometry.overlapping).toBe(false);
  await expect(page.locator('.console-page-content')).toHaveCSS(
    'padding-top',
    '16px',
  );

  if ((page.viewportSize()?.width ?? 0) >= 768) {
    const alignment = await page.evaluate(() => {
      const content = document.querySelector('.console-page-content');
      const title = document.querySelector(
        '.console-header:not([data-streaming-fallback]) .lcars-header-title',
      );
      if (!content || !title) throw new Error('Shared shell is missing');
      return {
        contentStart:
          content.getBoundingClientRect().left +
          parseFloat(getComputedStyle(content).paddingLeft),
        titleStart: title.getBoundingClientRect().left,
      };
    });
    expect(
      Math.abs(alignment.contentStart - alignment.titleStart),
    ).toBeLessThanOrEqual(1);
  }

  const widths = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
    overflowing: Array.from(document.querySelectorAll('body *'))
      .filter(
        (element) =>
          element.children.length === 0 &&
          element.getBoundingClientRect().width > 0 &&
          element.getBoundingClientRect().right > innerWidth + 1,
      )
      .map((element) => ({
        tag: element.tagName,
        class: element.className,
        text: element.textContent?.slice(0, 90),
        right: element.getBoundingClientRect().right,
        width: element.getBoundingClientRect().width,
      }))
      .slice(-15),
  }));
  expect(
    widths.document,
    JSON.stringify(widths.overflowing),
  ).toBeLessThanOrEqual(widths.viewport);
}

/* The three-dots overflow menu is the one constant control in the header's
   top-right slot on every page. Task and session detail once shipped it in
   the mobile utilities variant only, so desktop headers on those routes had
   no overflow menu at all; assert the variant that is visible at this width
   (mobile below 64em, desktop from 64em up - see the .console-utilities--*
   rules) carries it on every page, and that the commandless 404 shows
   nothing. */
async function expectOneHeaderOverflowMenu(
  page: Page,
  current: string,
  visible: boolean,
) {
  const desktopSlot = (page.viewportSize()?.width ?? 0) >= 64 * 16;
  const header = page.locator(
    `.console-header[data-current="${current}"]:not([data-streaming-fallback])`,
  );
  const utilities = header.locator(
    `.console-utilities--${desktopSlot ? 'desktop' : 'mobile'}`,
  );
  const trigger = utilities.getByRole('button', {
    name: 'More console options',
  });
  if (visible) {
    await expect(trigger).toBeVisible();
  } else {
    await expect(trigger).toHaveCount(0);
  }
}

/* Work's sub-pages and the sub-navigation entry each one marks current
   (docs/console-information-architecture.md); credentials counts as Jobs. */
const WORK_SUBPAGES = [
  { path: '/work', current: 'Home' },
  { path: '/work?view=items', current: 'Items' },
  { path: '/work/workflows', current: 'Workflows' },
  { path: '/work/schedules', current: 'Schedules' },
  { path: '/work/jobs', current: 'Jobs' },
  { path: '/work/jobs/credentials', current: 'Jobs' },
  { path: '/work/issues', current: 'Issue sources' },
  { path: '/work/performance', current: 'Performance' },
] as const;

usePopulatedFixtures();

test.describe('shared mobile header on every console page and view @mobile-layout', () => {
  for (const width of [820, 1280]) {
    test(`keeps Bridge content reachable in a ${width}px by 236px window`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 236 });
      await setE2eAdminUser(page);
      await page.goto('/');
      await expectOneSharedMobileHeader(page, 'deck');
      const skip = page.getByRole('link', {
        name: 'Skip to content',
        exact: true,
      });
      await skip.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('main')).toBeFocused();
      await expect(page.getByRole('main')).toBeInViewport();
    });
  }

  test('keeps the fallback-font Bridge header inside its frame', async ({
    page,
  }) => {
    await page.route('**/*.woff2', (route) => route.abort());
    await page.setViewportSize({ width: 1024, height: 768 });
    await setE2eAdminUser(page);
    await page.goto('/');
    await expectOneSharedMobileHeader(page, 'deck');
    await expect(
      page.getByRole('heading', { name: 'Bridge', exact: true }),
    ).toBeInViewport();
  });

  for (const width of [768, 1024, 1280]) {
    test(`keeps New work in the header from ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await setE2eAdminUser(page);
      await page.goto('/work');
      const header = page.locator(
        '.console-header:not([data-streaming-fallback])',
      );
      await expect(
        header.getByRole('button', { name: 'New work', exact: true }),
      ).toBeVisible();
      await header
        .getByRole('button', { name: 'More console options' })
        .click();
      await expect(
        page.getByRole('menuitem', {
          name: 'New work',
          exact: true,
          includeHidden: true,
        }),
      ).toHaveCount(0);
    });
  }
  for (const viewport of PHONE_VIEWPORTS) {
    test(`renders the inherited header everywhere at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      expect(page.viewportSize()).toEqual(viewport);
      await setE2eAdminUser(page);

      for (const view of AUTHENTICATED_VIEWS) {
        await test.step(view.name, async () => {
          await page.goto(view.path);
          await expectOneSharedMobileHeader(page, view.current);
          await expectOneHeaderOverflowMenu(
            page,
            view.current,
            view.overflowMenu,
          );
          await expect(
            page.locator('.lcars-command-utilities').getByRole('button', {
              name: 'New work',
              exact: true,
            }),
          ).toBeHidden();
        });
      }
    });

    test(`opens New work from the phone menu at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await setE2eAdminUser(page);
      await page.goto('/work?repo=supersprinklesracing%2Fsprinkles');
      const utilities = page.locator('.console-utilities--mobile');
      const trigger = utilities.getByRole('button', {
        name: 'More console options',
      });
      await expect(
        utilities.getByRole('button', { name: 'New work', exact: true }),
      ).toBeHidden();
      await trigger.click();
      const newWork = page.getByRole('menuitem', {
        name: 'New work',
        exact: true,
      });
      await expect(page.getByRole('menuitem').first()).toHaveText('New work');
      await newWork.click();
      const dialog = page.getByRole('dialog', {
        name: 'New work',
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await expect(page.getByRole('menu')).toBeHidden();
      await expect(
        dialog.getByRole('textbox', { name: 'Description' }),
      ).toBeFocused();
      // One watched repository makes the hermetic fixture's scope read-only.
      await expect(
        dialog.getByText('Repo · supersprinklesracing/sprinkles', {
          exact: true,
        }),
      ).toBeVisible();
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    });

    test(`fits the Work sub-navigation at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await setE2eAdminUser(page);

      for (const subpage of WORK_SUBPAGES) {
        await test.step(subpage.path, async () => {
          await page.goto(subpage.path);
          const subnav = page.getByRole('navigation', { name: 'Work pages' });
          const toggle = subnav.getByRole('button', {
            name: `Work pages · ${subpage.current}`,
          });
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          await expect(subnav.getByRole('link')).toHaveCount(0);
          await toggle.click();
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
          const links = subnav.getByRole('link');
          await expect(links).toHaveText([
            'Home',
            'Items',
            'Workflows',
            'Schedules',
            'Jobs',
            'Issue sources',
            'Performance',
          ]);
          await expect(subnav.locator('[aria-current="page"]')).toHaveText(
            subpage.current,
          );
          // Every entry is a full touch target and inside the viewport; the
          // row wraps rather than pushing the document sideways.
          for (const box of await links.evaluateAll((elements) =>
            elements.map((element) => {
              const rect = element.getBoundingClientRect();
              return { height: rect.height, right: rect.right };
            }),
          )) {
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.right).toBeLessThanOrEqual(viewport.width);
          }
          const widths = await page.evaluate(() => ({
            document: document.documentElement.scrollWidth,
            viewport: window.innerWidth,
          }));
          expect(widths.document).toBeLessThanOrEqual(widths.viewport);
        });
      }
    });

    test(`keeps the session-detail header controls to one row at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await setE2eAdminUser(page);
      await page.goto(`/sessions/${E2E_ISSUE_AGENT_SESSION_ID}`);

      const header = page.locator(
        '.console-header[data-current="sessions"]:not([data-streaming-fallback])',
      );
      const mobileUtilities = header.locator('.console-utilities--mobile');
      const refreshButton = mobileUtilities.getByRole('button', {
        name: 'Refresh',
      });
      const overflowButton = mobileUtilities.getByRole('button', {
        name: 'More console options',
      });
      await expectOneSharedMobileHeader(page, 'sessions');

      // The session timestamp belongs on the desktop command rail. At a phone
      // width it used to force the refresh and overflow controls into a second
      // row, leaving the shared title bay unusably narrow.
      await expect(mobileUtilities.getByText(/^Updated /)).toBeHidden();
      await expect(refreshButton).toBeVisible();
      await expect(overflowButton).toBeVisible();

      const [refreshBox, overflowBox] = await Promise.all([
        refreshButton.boundingBox(),
        overflowButton.boundingBox(),
      ]);
      expect(refreshBox).not.toBeNull();
      expect(overflowBox).not.toBeNull();
      expect(Math.abs(refreshBox!.y - overflowBox!.y)).toBeLessThanOrEqual(1);
    });

    test(`hides the shared nav header on login at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/login');
      await expect(page.locator('.console-header')).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Agent LCARS' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Sign in with GitHub' }),
      ).toBeVisible();

      const widths = await page.evaluate(() => ({
        document: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      }));
      expect(widths.document).toBeLessThanOrEqual(widths.viewport);
    });
  }

  test('keeps the session-detail header controls to one row at tablet width', async ({
    page,
  }) => {
    await page.setViewportSize(TABLET_VIEWPORT);
    await setE2eAdminUser(page);
    await page.goto(`/sessions/${E2E_ISSUE_AGENT_SESSION_ID}`);

    const header = page.locator(
      '.console-header[data-current="sessions"]:not([data-streaming-fallback])',
    );
    const mobileUtilities = header.locator('.console-utilities--mobile');
    const refreshButton = mobileUtilities.getByRole('button', {
      name: 'Refresh',
    });
    const overflowButton = mobileUtilities.getByRole('button', {
      name: 'More console options',
    });
    await expectOneSharedMobileHeader(page, 'sessions');
    await expect(refreshButton).toBeVisible();
    await expect(overflowButton).toBeVisible();

    const [refreshBox, overflowBox] = await Promise.all([
      refreshButton.boundingBox(),
      overflowButton.boundingBox(),
    ]);
    expect(refreshBox).not.toBeNull();
    expect(overflowBox).not.toBeNull();
    expect(Math.abs(refreshBox!.y - overflowBox!.y)).toBeLessThanOrEqual(1);
  });

  for (const viewport of DESKTOP_VIEWPORTS) {
    for (const view of AUTHENTICATED_VIEWS) {
      const diagnostic = ['deck', 'shuttlebay', 'agents', 'costs'].includes(
        view.current,
      );
      const links = diagnostic
        ? ['Bridge', 'Agents', 'Shuttlebay', 'Costs', 'Developer']
        : ['Work', 'Inbox', 'Sessions', 'Artifacts', 'Diagnostics'];

      test(`fits ${view.name} in a ${viewport.width}px viewport`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        await setE2eAdminUser(page);
        await page.goto(view.path);
        await expectOneSharedMobileHeader(page, view.current);
        await expectOneHeaderOverflowMenu(
          page,
          view.current,
          view.overflowMenu,
        );

        const rail = page.locator('nav[aria-label="Console sections"]');
        await expect(rail.getByRole('link')).toHaveCount(links.length);
        for (const name of links) {
          await expect(
            rail.getByRole('link', { name, exact: true }),
          ).toBeVisible();
        }
      });
    }
  }
});
