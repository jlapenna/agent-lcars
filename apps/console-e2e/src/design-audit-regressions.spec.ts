import { expect, test } from '@playwright/test';

import { E2E_CLI_SESSION_IDS, usePopulatedFixtures } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

usePopulatedFixtures();
useE2eAdminBeforeEach();

test.describe('audit regressions @design-audit', () => {
  test('gives overflowing Markdown evidence a keyboard scroll stop and removes it when it fits', async ({
    page,
  }) => {
    const line = 'evidence-'.repeat(25);
    const markdown = [
      '```text',
      line,
      '```',
      '',
      '| ' +
        Array.from({ length: 12 }, (_, i) => `Column${i}`).join(' | ') +
        ' |',
      '| ' + Array.from({ length: 12 }, () => '---').join(' | ') + ' |',
      '| ' +
        Array.from({ length: 12 }, (_, i) => `Value${i}`).join(' | ') +
        ' |',
    ].join('\n');
    await page.route('**/report.md', (route) =>
      route.fulfill({
        body: markdown,
        contentType: 'text/markdown',
        headers: { 'access-control-allow-origin': '*' },
      }),
    );
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/sessions/${E2E_CLI_SESSION_IDS.live}`);
    await page
      .getByTestId('session-results')
      .getByRole('button', { name: 'Preview report.md' })
      .click();
    const code = page.getByRole('region', { name: 'Code block', exact: true });
    const table = page.getByRole('region', {
      name: 'Markdown table',
      exact: true,
    });
    for (const region of [code, table]) {
      await expect(region).toHaveAttribute('tabindex', '0');
      await expect(region).toHaveAttribute(
        'title',
        'Scroll sideways to read all content',
      );
      await region.focus();
      await page.keyboard.press('ArrowRight');
      await expect
        .poll(() => region.evaluate((node) => node.scrollLeft))
        .toBeGreaterThan(0);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 3840, height: 900 });
    for (const region of [code, table]) {
      await expect
        .poll(() =>
          region.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
        )
        .toBe(true);
      await expect(region).not.toHaveAttribute('tabindex', '0');
      await expect(region).not.toHaveAttribute(
        'title',
        'Scroll sideways to read all content',
      );
    }
  });

  test('keeps cost identities within their cells and lets the keyboard scroll the ledger', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto('/costs');
    const ledger = page
      .getByRole('region', { name: 'Issue spending rows', exact: true })
      .first();
    await expect(ledger).toBeVisible();
    const references = ledger.locator('.ledger-issue-identity');
    await expect(references.first()).toBeVisible();
    const collisions = await references.evaluateAll((identities) =>
      identities.some((identity) => {
        const cell = identity.closest('td');
        if (!cell) return true;
        const bounds = cell.getBoundingClientRect();
        return [...identity.children].some((child) => {
          const box = child.getBoundingClientRect();
          return box.left < bounds.left - 1 || box.right > bounds.right + 1;
        });
      }),
    );
    expect(collisions).toBe(false);
    await expect(
      ledger.getByRole('columnheader', { name: 'Sessions', exact: true }),
    ).toHaveCSS('text-align', 'right');
    expect(
      await ledger.evaluate((node) => node.scrollWidth > node.clientWidth),
    ).toBe(true);
    await expect(ledger).toHaveAttribute('tabindex', '0');
    await expect(ledger).toHaveAttribute(
      'title',
      'Scroll sideways to read all columns',
    );
    await ledger.focus();
    await page.keyboard.press('ArrowRight');
    await expect
      .poll(() => ledger.evaluate((node) => node.scrollLeft))
      .toBeGreaterThan(0);
    await testInfo.attach('ledger-keyboard-scroll', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    await page.setViewportSize({ width: 2560, height: 900 });
    await expect
      .poll(() =>
        ledger.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      )
      .toBe(true);
    await expect(ledger).not.toHaveAttribute('tabindex', '0');
    await expect(ledger).not.toHaveAttribute(
      'title',
      'Scroll sideways to read all columns',
    );
  });

  test('keeps phone Settings fields touchable and notification labels within the page', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto('/settings');
    const fields = page.getByRole('combobox');
    await expect(fields.first()).toBeVisible();
    const undersized = await fields.evaluateAll((elements) =>
      elements
        .filter((element) => element.getBoundingClientRect().height > 0)
        .some((element) => element.getBoundingClientRect().height < 44),
    );
    expect(undersized).toBe(false);
    const background = page
      .getByRole('button', { name: /background notifications/ })
      .first();
    await expect(background).toBeVisible();
    const bounds = await background.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        right: box.right,
        viewport: innerWidth,
        clipped: element.scrollWidth > element.clientWidth + 1,
      };
    });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(bounds.viewport);
    expect(bounds.clipped).toBe(false);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320);
    await testInfo.attach('phone-settings-labels', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  });

  test('keeps tablet form fields and navigation at the shared touch minimum', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto('/sessions');
    const repository = page.getByRole('combobox', {
      name: 'Repository',
      exact: true,
    });
    await expect(repository).toBeVisible();
    expect((await repository.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    const navigation = page.locator('.console-header .lcars-nav-pill:visible');
    await expect(navigation).toHaveCount(4);
    expect(
      await navigation.evaluateAll((links) =>
        links.every((link) => {
          const box = link.getBoundingClientRect();
          return box.width >= 44 && box.height >= 44;
        }),
      ),
    ).toBe(true);
  });
});

test.describe('coarse pointer audit @design-audit', () => {
  test.use({ hasTouch: true });
  test('retains touch targets in the wide header', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    const refresh = page
      .getByRole('banner')
      .getByRole('button', { name: 'Refresh', exact: true });
    await expect(refresh).toBeVisible();
    expect((await refresh.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  });
});
