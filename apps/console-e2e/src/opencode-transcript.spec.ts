import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { resetCliSessions } from './seed';
import {
  E2E_ADMIN_HEADERS,
  useE2eAdminBeforeEach,
} from './util/e2e-test-utils';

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

test("reads a session in a developer's order, on a phone @session-page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sessions/e2e-opencode-full');
  await expect(page.getByTestId('session-standing')).toBeVisible();
  // The closing message is open, each speaker linking to its turn.
  await expect(
    page
      .getByTestId('session-latest')
      .locator('.decision-turn:not(details *)')
      .getByRole('link', { name: 'Agent' }),
  ).toHaveAttribute('href', /^\/sessions\/e2e-opencode-full#turn=/);
  const headings = await page.locator('.ops-panel__title').allTextContents();
  expect(
    headings.filter((heading) =>
      ['Standing', 'Latest', 'Transcript', 'Session details'].includes(heading),
    ),
  ).toEqual(['Standing', 'Latest', 'Transcript', 'Session details']);
  await expect(page.getByTestId('session-details')).not.toHaveAttribute(
    'open',
    '',
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('opens a tool failure from the loaded outline and returns to the transcript', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/sessions/e2e-opencode-full');
  await expect(
    page.getByRole('button', { name: 'Original events' }),
  ).toBeEnabled();
  await expect(page.getByText('read failed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Session outline' }).click();
  await page.getByLabel('Outline entries').selectOption('Failure');
  await page.getByRole('button', { name: /Failure.*File not found/ }).click();
  const selected = page
    .getByTestId('transcript-timeline')
    .locator('[aria-current="true"]');
  await expect(selected).toBeFocused();
  await expect(
    selected.getByText('File not found', { exact: true }),
  ).toBeVisible();
  await expect(selected.locator('details')).toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'Show full timeline' }).click();
  await expect(page.getByText('Audit the OpenCode archive.')).toBeVisible();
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
    timeline.locator('pre').filter({ hasText: 'git status --short' }),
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

test('exports the entire archived session including events outside the active filter', async ({
  page,
}) => {
  await page.goto('/sessions/e2e-claude-paginated');
  await page.getByLabel('Search loaded events').fill('First page');
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export full ATIF' }).click();
  const download = await downloaded;
  const contents = await readFile(await download.path(), 'utf8');
  expect(contents).toContain('First page prompt.');
  expect(contents).toContain('Second page terminal turn.');
  expect(contents).toContain('"partial":false');
  await download.delete();
  await expect(page.getByTestId('transcript-load-more')).toHaveCount(0);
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
    });
    window.addEventListener('complete-tool', () =>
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
    );
  });
  await page.goto('/sessions/e2e-claude-paginated');
  await page.getByRole('button', { name: 'Follow local file' }).click();
  await expect(page.getByText('Local only prompt')).toBeVisible();
  await expect(page.getByText('First page prompt.')).toHaveCount(0);
  const call = page.getByRole('button', { name: /echo local/ });
  await expect(call).toBeVisible();
  await expect(call).toHaveAttribute('data-status', 'unknown');
  await page.evaluate(() => window.dispatchEvent(new Event('complete-tool')));
  await expect(call).toHaveAttribute('data-status', 'done');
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

test('refreshes a local OpenCode 2 export and restores the selected archive', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let finished = false;
    window.addEventListener('finish-export', () => {
      finished = true;
    });
    Object.assign(window, {
      showOpenFilePicker: async () => [
        {
          name: 'session.json',
          getFile: async () =>
            new File(
              [
                JSON.stringify({
                  info: { id: 'ses_local' },
                  messages: [
                    { type: 'user', text: 'Inspect the local export' },
                    {
                      type: 'assistant',
                      content: [
                        {
                          type: 'tool',
                          name: 'shell',
                          id: 'call',
                          state: {
                            input: { command: 'inspect local' },
                            ...(finished
                              ? {
                                  status: 'error',
                                  error: { message: 'Local command failed' },
                                }
                              : { status: 'running' }),
                          },
                        },
                      ],
                    },
                    ...(finished
                      ? [{ type: 'idle', outcome: 'interrupted' }]
                      : []),
                  ],
                }),
              ],
              'session.json',
              { lastModified: finished ? 2 : 1 },
            ),
        },
      ],
    });
  });
  await page.goto('/sessions/e2e-opencode-full');
  await page.getByRole('button', { name: 'Follow local file' }).click();
  await expect(page.getByText('Inspect the local export')).toBeVisible();
  const tool = page.getByRole('button', { name: /inspect local/ });
  await expect(tool).toHaveAttribute('data-status', 'unknown');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-export')));
  await expect(tool).toHaveAttribute('data-status', 'failed');
  await expect(page.getByTestId('transcript-result-banner')).toContainText(
    'interrupted',
  );
  await page.getByLabel('Filter by tool').selectOption('shell');
  await expect(page.getByText('2 matching events')).toBeVisible();
  await page.getByLabel('Search loaded events').fill('command failed');
  await expect(page.getByText('1 matching events')).toBeVisible();
  await page.getByRole('button', { name: 'Next failure (1)' }).click();
  await expect(page.getByText('Failure 1 of 1')).toBeVisible();
  await expect(
    page.getByText('Local command failed', { exact: true }),
  ).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export loaded ATIF' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('session.atif.jsonl');
  const text = await readFile(await download.path(), 'utf8');
  expect(text).toContain('ATIF-v2.0');
  expect(text).toContain('Inspect the local export');
  expect(text).toContain('Local command failed');
  await page.getByRole('button', { name: 'Follow latest' }).click();
  await page.getByRole('button', { name: 'Pause following' }).click();
  await page.getByRole('button', { name: 'Original events' }).click();
  await page.getByText('tool result', { exact: true }).click();
  await expect(
    page.getByText('Local command failed', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Stop following' }).click();
  await expect(page.getByText('Audit the OpenCode archive.')).toBeVisible();
});

test('shows and revokes a live CLI window without reloading the detail page', async ({
  page,
  request,
}) => {
  await page.goto('/sessions/e2e-cli-session-live');
  await expect(page.getByTestId('live-dashboard-status')).toContainText(
    'Live updates connected',
    { timeout: 20_000 },
  );
  // The shared window also supplies Latest; this follows the recording.
  const shared = page
    .locator('#transcript')
    .getByText('Shared from the foreground CLI.');
  await expect(page.getByTestId('session-latest')).toHaveCount(0);
  await expect(shared).toHaveCount(0);
  expect(
    (
      await request.post('/api/e2e/seed', { data: { action: 'share-live' } })
    ).ok(),
  ).toBe(true);
  await expect(shared).toBeVisible({ timeout: 20000 });
  await expect(
    page
      .getByTestId('session-latest')
      .getByText('Shared from the foreground CLI.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Follow latest' }).click();
  expect(
    (
      await request.post('/api/e2e/seed', { data: { action: 'revoke-live' } })
    ).ok(),
  ).toBe(true);
  await expect(shared).toHaveCount(0, { timeout: 20000 });
  await expect(page.getByTestId('session-latest')).toHaveCount(0);
  await expect(page.getByTestId('cli-transcript-state')).toContainText(
    'expired',
  );
});

test('jumps from an Inbox preview to a later page without traversing cursors', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const path = '/sessions/e2e-claude-paginated';
  const api = '/api' + path + '/transcript';
  const preview = await page.request.get(api, {
    headers: E2E_ADMIN_HEADERS,
    params: { view: 'recent-messages', runId: 'work:paginated/r1' },
  });
  expect(preview.ok()).toBe(true);
  const { messages } = await preview.json();
  const requests: URL[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === api) requests.push(url);
  });
  await page.goto(path + messages.at(-1).anchor);
  await expect(page.getByText('Linked message · Recent context')).toBeVisible();
  await expect(
    page
      .locator('[aria-current="true"]')
      .filter({ hasText: 'Second page terminal turn.' }),
  ).toBeFocused();
  await page.getByRole('button', { name: 'Show more context' }).click();
  await expect(
    page.getByText('Page chunk 39 ', { exact: false }).first(),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Show full timeline' }).click();
  await expect(page.getByText('First page prompt.')).toBeVisible();
  await expect(page.getByTestId('transcript-load-more')).toBeVisible();
  expect(requests.map((url) => url.searchParams.get('view'))).toEqual([
    'turn-context',
  ]);
  expect(requests[0].searchParams.has('cursor')).toBe(false);
});
