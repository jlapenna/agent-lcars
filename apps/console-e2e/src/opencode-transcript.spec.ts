import { expect, test } from '@playwright/test';

import { resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();

test.beforeEach(async ({ request }) => {
  await resetCliSessions();
  const response = await request.post('/api/e2e/seed', {
    data: { action: 'seed-populated', transcripts: true },
  });
  expect(response.ok()).toBe(true);
});

test.afterAll(async () => {
  await resetCliSessions();
});

test('renders an archived OpenCode detail with collapsed long turns and safe tool disclosures', async ({
  page,
}) => {
  await page.goto('/sessions/e2e-opencode-full');
  const header = page.getByTestId('session-header');
  await expect(header).toBeVisible();
  await expect(header.getByText('opencode', { exact: true })).toBeVisible();
  const timeline = page.getByTestId('transcript-timeline');
  await expect(timeline.getByText('Audit the OpenCode archive.')).toBeVisible();
  await expect(
    timeline.getByText('Archive review complete.', { exact: false }),
  ).toBeVisible();
  await expect(
    timeline.getByRole('button', { name: /inspect archive/ }).first(),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Original events' }).click();
  const collapsed = timeline.getByTestId('transcript-elision');
  await expect(collapsed).toContainText('more events');
  await collapsed.locator('summary').first().click();
  await expect(
    collapsed.getByText('Archived turn 100.', { exact: false }).first(),
  ).toBeVisible();
  const longTurn = timeline
    .getByTestId('transcript-full-text')
    .filter({ hasText: 'Archived turn 449.' });
  await longTurn.locator('summary').click();
  await expect(
    longTurn.getByText('Archived turn 449.', { exact: false }),
  ).toContainText('bounded content '.repeat(200).trim());
  await timeline.getByText('tool: bash', { exact: true }).click();
  await expect(
    timeline.getByText('"command": "inspect archive"', { exact: false }),
  ).toBeVisible();
  await timeline.getByText('tool result', { exact: true }).first().click();
  await expect(
    timeline.getByText('<img src=x onerror=alert(1)> archive checked', {
      exact: true,
    }),
  ).toBeVisible();
  await timeline.getByText('tool result', { exact: true }).nth(1).click();
  await expect(
    timeline.getByText('File not found', { exact: true }),
  ).toBeVisible();
  await expect(
    timeline.locator('script, img, a[href^="javascript:"]'),
  ).toHaveCount(0);
  expect(await page.evaluate(() => 'archiveInjected' in window)).toBe(false);
});

test('renders an archived Antigravity detail with user, assistant, and tool disclosures', async ({
  page,
}) => {
  await page.goto('/sessions/e2e-antigravity-full');
  const header = page.getByTestId('session-header');
  await expect(header).toBeVisible();
  await expect(header.getByText('antigravity', { exact: true })).toBeVisible();
  const timeline = page.getByTestId('transcript-timeline');
  await expect(
    timeline.getByText('Audit the Antigravity session archive.'),
  ).toBeVisible();
  await expect(
    timeline.getByText('Inspecting the Antigravity archive.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Original events' }).click();
  await timeline.getByText('tool: run_command', { exact: true }).click();
  await expect(
    timeline.getByText('git status --short', { exact: false }),
  ).toBeVisible();
  await timeline.getByText('tool result', { exact: true }).first().click();
  await expect(
    timeline.getByText('Command exited with code 0.', { exact: false }),
  ).toBeVisible();
});

test('loads multi-page JSONL transcripts incrementally with mobile-safe touch target', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sessions/e2e-claude-paginated');
  const timeline = page.getByTestId('transcript-timeline');
  await expect(timeline.getByText('First page prompt.')).toBeVisible();
  await expect(timeline.getByText('Second page terminal turn.')).toHaveCount(0);

  const loadMore = page.getByTestId('transcript-load-more');
  await expect(loadMore).toBeVisible();
  const box = await loadMore.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

  await loadMore.click();
  await expect(timeline.getByText('Second page terminal turn.')).toBeVisible();
  await expect(loadMore).toHaveCount(0);
});

test('distinguishes a valid empty OpenCode archive', async ({ page }) => {
  await page.goto('/sessions/e2e-opencode-empty');
  await expect(page.getByTestId('session-header')).toBeVisible();
  await expect(
    page.getByText('No transcript events.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId('transcript-warning')).toHaveCount(0);
});

for (const [id, warning] of [
  ['malformed', 'malformed'],
  ['unavailable', 'unavailable or expired'],
] as const) {
  test(`keeps OpenCode metadata visible for an ${id} archive`, async ({
    page,
  }) => {
    await page.goto(`/sessions/e2e-opencode-${id}`);
    await expect(page.getByTestId('session-header')).toBeVisible();
    await expect(page.getByTestId('transcript-warning')).toContainText(warning);
    await expect(
      page.getByText('No transcript events.', { exact: true }),
    ).toHaveCount(0);
  });
}

test('follows a local JSONL file through a tool result and returns to the archive', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const lines = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Local only prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              id: 'b',
              input: { command: 'echo local' },
            },
          ],
        },
      }),
    ];
    Object.assign(window, {
      showOpenFilePicker: async () => [
        {
          name: 'local.jsonl',
          getFile: async () =>
            new File([lines.join('\n') + '\n'], 'local.jsonl', {
              lastModified: lines.length,
            }),
        },
      ],
      completeTool: () =>
        lines.push(
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'b',
                  content: 'local output',
                },
              ],
            },
          }),
        ),
    });
  });
  await page.goto('/sessions/e2e-claude-paginated');
  await page.getByRole('button', { name: 'Follow local file' }).click();
  await expect(page.getByText('Local only prompt')).toBeVisible();
  await expect(page.getByText('First page prompt.')).toHaveCount(0);
  const call = page.getByRole('button', { name: /echo local/ });
  await expect(call).toBeVisible();
  const row = page.locator('[data-action-id]').filter({ has: call });
  await expect(row).toHaveAttribute('data-status', 'unknown');
  await page.evaluate(() =>
    (window as Window & { completeTool: () => void }).completeTool(),
  );
  await expect(row).toHaveAttribute('data-status', 'done');
  await call.click();
  await expect(page.getByText('local output')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Local only prompt')).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  await page.getByRole('button', { name: 'Stop following' }).click();
  await expect(page.getByText('First page prompt.')).toBeVisible();
  await expect(page.getByText('Local only prompt')).toHaveCount(0);
});
