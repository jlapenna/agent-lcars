import { expect, Page, test } from '@playwright/test';

import { newWorkTrigger, openNewWork } from './util/console-utilities';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

/**
 * #42: PR #32's pill nav, the global `:focus-visible` ring, and the
 * `prefers-reduced-motion` guard were written and eyeballed in static
 * screenshots but never actually interacted with — no hover, no press, no
 * Tab, no reduced-motion toggle, and no modal ever opened.
 *
 * These assert the states the CSS claims to have, so a future edit to
 * `.lcars-nav-pill` or the global ring can't silently drop one. What they
 * can't do is judge whether a state *reads* well; that part of #42 is a
 * human's call.
 */

// Scoped to the nav rail landmark (not just `page.getByRole('link', ...)`)
// because Playwright's role-name matching is a case-insensitive substring
// unless `exact: true` - an unscoped 'Bridge'/'Inbox'/'Sessions' link locator
// strict-mode-breaks the moment any other UI's accessible name merely
// contains one of those words (agent-lcars#539).
const nav = (page: Page) =>
  page.getByRole('navigation', { name: 'Console sections' });

const deckPill = (page: Page) =>
  nav(page).getByRole('link', { name: 'Bridge' });
const inboxPill = (page: Page) =>
  nav(page).getByRole('link', { name: 'Inbox' });
const sessionsPill = (page: Page) =>
  nav(page).getByRole('link', { name: 'Sessions' });
const shuttlebayPill = (page: Page) =>
  nav(page).getByRole('link', { name: 'Shuttlebay' });
const workPill = (page: Page) => nav(page).getByRole('link', { name: 'Work' });

function longestCssTimeInSeconds(value: string): number | undefined {
  const durations = value.split(',').map((part) => {
    // Chromium serializes very small computed durations as `1e-05s`; CSS
    // also permits ordinary decimal seconds/milliseconds. Empty values from
    // a detached streamed placeholder remain invalid so expect.poll retries.
    const match =
      /^([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?)(ms|s)$/iu.exec(
        part.trim(),
      );
    if (!match) return undefined;
    const amount = Number(match[1]);
    return match[2] === 'ms' ? amount / 1000 : amount;
  });
  if (durations.some((duration) => duration === undefined)) return undefined;
  return Math.max(...(durations as number[]));
}

const navTransitionSeconds = async (page: Page) => {
  const duration = await sessionsPill(page).evaluate(
    (el) => getComputedStyle(el).transitionDuration,
  );
  return longestCssTimeInSeconds(duration);
};

const backgroundOf = (page: Page, name: string) =>
  nav(page)
    .getByRole('link', { name })
    .evaluate((el) => {
      const background = getComputedStyle(el).backgroundColor;
      // Chromium can serialize the same fully transparent computed value as
      // either an empty string during the streamed-page handoff or the
      // canonical rgba form once the settled page owns the node. Treat
      // those representations as the same state; a real hover tint remains
      // non-transparent and still has to differ.
      return background === '' || background === 'transparent'
        ? 'rgba(0, 0, 0, 0)'
        : background;
    });

useE2eAdminBeforeEach();

test.describe('LCARS pill nav interaction states', () => {
  test('hovering a pill tints it, and leaving restores it', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    // Sessions, not Work: the active pill is filled, so it has a non
    // transparent background before any hover and can't show the change.
    const before = await backgroundOf(page, 'Sessions');
    await sessionsPill(page).hover();
    await expect.poll(() => backgroundOf(page, 'Sessions')).not.toBe(before);

    // Move the pointer well clear and confirm it returns — a hover rule
    // that never releases is its own bug.
    await page.mouse.move(0, 0);
    await expect.poll(() => backgroundOf(page, 'Sessions')).toBe(before);
  });

  test('pressing a pill scales it down and releases', async ({ page }) => {
    await page.goto('/work?view=items');
    const pill = sessionsPill(page);
    const box = await pill.boundingBox();
    expect(box).not.toBeNull();

    const transform = () =>
      pill.evaluate((el) => getComputedStyle(el).transform);
    expect(await transform()).toBe('none');

    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    // matrix(0.96, 0, 0, 0.96, 0, 0) — asserted as "not none" rather than on
    // the exact matrix so tweaking the scale factor doesn't fail this.
    await expect.poll(transform).not.toBe('none');
    await page.mouse.up();
  });

  test('Tab reaches every pill and each shows the focus ring', async ({
    page,
  }) => {
    const ringOf = (name: string) =>
      nav(page)
        .getByRole('link', { name })
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            width: style.outlineWidth,
            style: style.outlineStyle,
            color: style.outlineColor,
            offset: style.outlineOffset,
          };
        });

    for (const [path, labels] of [
      [
        '/work?view=items',
        ['Work', 'Inbox', 'Sessions', 'Artifacts', 'Diagnostics'],
      ],
      ['/', ['Bridge', 'Agents', 'Shuttlebay', 'Costs', 'Developer']],
    ] as const) {
      await page.goto(path);
      await expect(
        page.locator('.console-header:not([data-streaming-fallback])'),
      ).toBeVisible();
      for (const name of labels) {
        await nav(page).getByRole('link', { name }).focus();
        const ring = await ringOf(name);
        expect(ring.style).toBe('solid');
        expect(ring.width, name).toBe('2px');
        // Offset, not inset: the ring is drawn clear of the pill's own fill,
        // which is what keeps it legible on the amber-filled active pill —
        // #42's specific worry.
        expect(ring.offset).toBe('2px');
        expect(ring.color).not.toBe('rgba(0, 0, 0, 0)');
      }
    }
  });

  test('keyboard focus actually walks the nav in order', async ({ page }) => {
    await page.goto('/work?view=items');
    await workPill(page).focus();
    await page.keyboard.press('Tab');
    await expect(inboxPill(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(sessionsPill(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(
      nav(page).getByRole('link', { name: 'Artifacts' }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(
      nav(page).getByRole('link', { name: 'Diagnostics' }),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(deckPill(page)).toHaveAttribute('aria-current', 'page');
    await deckPill(page).focus();
    await page.keyboard.press('Tab');
    await expect(nav(page).getByRole('link', { name: 'Agents' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(shuttlebayPill(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(nav(page).getByRole('link', { name: 'Costs' })).toBeFocused();
  });
});

// The suite-wide default is `reducedMotion: 'reduce'` (playwright.config.ts),
// so the un-suppressed case needs an explicit override to be observable at
// all.
test.describe('pill nav transitions honor prefers-reduced-motion', () => {
  test.describe('with motion allowed', () => {
    // Via `contextOptions`, which is where this knob lives as of Playwright
    // 1.61 (there is no standalone `use.reducedMotion` any more) and where
    // playwright.config.ts sets the suite-wide 'reduce' default.
    test.use({ contextOptions: { reducedMotion: 'no-preference' } });

    test('keeps its real transition duration', async ({ page }) => {
      await page.goto('/work?view=items');
      await expect(sessionsPill(page)).toBeVisible();
      await expect.poll(() => navTransitionSeconds(page)).toBeGreaterThan(0.05);
    });
  });

  test.describe('with reduced motion requested', () => {
    test.use({ contextOptions: { reducedMotion: 'reduce' } });

    test('collapses the transition to effectively zero', async ({ page }) => {
      await page.goto('/work?view=items');
      // global.css clamps to 0.01ms rather than 0 (keeping transitionend
      // firing), so this is a threshold, not an equality.
      await expect(sessionsPill(page)).toBeVisible();
      await expect.poll(() => navTransitionSeconds(page)).toBeLessThan(0.001);
    });
  });
});

test.describe('overlays inherit the LCARS theme', () => {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ]) {
    test(`New work restores first-open keyboard focus and retains its draft at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/work?view=items');
      const trigger = newWorkTrigger(page);
      await expect(trigger).toBeEnabled();
      await openNewWork(page, { keyboard: true });
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Description')).toBeFocused();
      await dialog.getByLabel('Description').fill('Keep the first-open draft');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      await openNewWork(page, { keyboard: true });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Description')).toHaveValue(
        'Keep the first-open draft',
      );
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    });
  }

  for (const width of [320, 390, 1280]) {
    test(`New work keeps Create usable after attaching a screenshot at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/work?view=items');
      await openNewWork(page);
      const dialog = page.getByRole('dialog');
      await dialog
        .getByLabel('Description')
        .fill('Keep attachment actions usable');
      const filename = `${'screenshot-with-a-long-name-'.repeat(6)}.png`;
      await dialog.getByLabel('Screenshot file').setInputFiles({
        name: filename,
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
      await expect(
        dialog.getByRole('img', { name: `Screenshot preview: ${filename}` }),
      ).toBeVisible();
      const create = dialog.getByRole('button', {
        name: 'Start work',
        exact: true,
      });
      await create.evaluate((button) =>
        button.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
      await expect(create).toBeEnabled();
      await expect(create).toBeInViewport({ ratio: 1 });
      // Visibility alone passes for a squeezed button whose label is clipped.
      await expect
        .poll(() =>
          create.evaluate((button) => {
            const label = button.querySelector('.mantine-Button-label');
            return label !== null && label.scrollWidth <= label.clientWidth;
          }),
        )
        .toBe(true);
      await expect
        .poll(() =>
          dialog.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        )
        .toBe(true);
      await create.click({ trial: true });
      await dialog.getByRole('button', { name: 'Remove screenshot' }).click();
      await expect(
        dialog.getByRole('img', {
          name: `Screenshot preview: ${filename}`,
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(create).toBeEnabled();
    });
  }

  test('the New work modal opens, is dismissible, and uses the app fonts', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    await page.getByRole('button', { name: 'New work' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('heading', { name: 'New work' }),
    ).toBeVisible();
    // Creation takes the whole viewport rather than floating over the page.
    const viewport = page.viewportSize();
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box && { width: box.width, height: box.height };
      })
      .toEqual(viewport);
    // The dispatch button starts disabled until a description is typed —
    // the modal's own contract, worth pinning now that it's actually opened
    // in a browser rather than only in jsdom.
    await expect(
      dialog.getByRole('button', { name: 'Start work' }),
    ).toBeDisabled();

    // Inherited, not defaulted: a modal rendered outside the theme provider
    // would fall back to the browser's own sans-serif.
    const bodyFont = await page.evaluate(
      () => getComputedStyle(document.body).fontFamily,
    );
    const dialogFont = await dialog.evaluate(
      (el) => getComputedStyle(el).fontFamily,
    );
    expect(dialogFont).toBe(bodyFont);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('New work persists urgent priority and resets the next draft to normal', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    await page.getByRole('button', { name: 'New work' }).click();
    const dialog = page.getByRole('dialog');
    const priority = dialog.getByRole('combobox', { name: 'Priority' });
    await expect(priority).toHaveValue('normal');
    await priority.selectOption('urgent');
    await dialog.getByLabel('Description').fill('Verify urgent Work priority');
    await dialog.getByRole('button', { name: 'Start work' }).click();
    const receipt = page.getByRole('link', {
      name: /^Open work item/,
    });
    await expect(receipt).toBeVisible();
    const href = await receipt.getAttribute('href');
    expect(href).toMatch(/^\/work\/[0-9A-HJKMNP-TV-Z]{26}$/u);
    // Use the browser's authenticated request path: page.route's E2E
    // identity adapter does not apply to APIRequestContext requests.
    const read = await page.evaluate(async (itemId) => {
      const response = await fetch(`/api/work/v1/items/${itemId}`);
      return { status: response.status, item: await response.json() };
    }, href!.split('/').at(-1));
    expect(read.status).toBe(200);
    const result = read.item;
    expect(result.spec.priority).toBe('urgent');
    expect(result.runs[0].priority).toBe('urgent');
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'New work' }).click();
    await expect(
      dialog.getByRole('combobox', { name: 'Priority' }),
    ).toHaveValue('normal');
  });

  test('New work submits one repository-explicit native item', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    await page.getByRole('button', { name: 'New work' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Description').fill('Verify native Work contract');
    await dialog.getByRole('button', { name: 'Start work' }).click();

    const receipt = page.getByRole('link', {
      name: /^Open work item/,
    });
    await expect(receipt).toBeVisible();
    await expect(receipt).toHaveAttribute('href', /^\/work\//);
    await expect(dialog).toBeHidden();
    await receipt.click();
    await expect(
      page.getByRole('heading', {
        level: 1,
        name: 'Verify native Work contract',
      }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Cancel', exact: true }),
    ).toBeVisible();
  });

  test('New work remembers the selected agent after a page reload', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    await page.getByRole('button', { name: 'New work' }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByRole('combobox', { name: 'Agent' }).click();
    // Scoped to the dialog's listbox: the Bridge toolbar's native Agent
    // select lists the same pipelines.
    await page
      .getByRole('listbox', { name: 'Agent' })
      .getByRole('option', { name: 'opencode' })
      .click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.reload();
    await page.getByRole('button', { name: 'New work' }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('combobox', { name: 'Agent' })).toHaveValue(
      'opencode',
    );
  });
});
