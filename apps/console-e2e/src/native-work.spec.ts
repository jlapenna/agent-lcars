import { expect, type Locator, type Page, test } from '@playwright/test';

import { resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  NATIVE_WORK_ID as ID,
  NATIVE_WORK_TITLE as TITLE,
  readNativeRuns,
  seedDetailNavigationEvidence,
  seedNativeHandoff,
  seedQuestion,
  seedRelatedReview,
  seedTaskDelivery,
  WORK_ADMIN_HEADERS,
  workAdminHeaders,
} from './util/native-work';
import { readTaskAdmission } from './util/orchestrator-seed';

const BUSY =
  'This item already has a run or a pull request in progress. Check its status before trying again.';
const DETAIL = `/work/${ID}`;
const API = `/api/work/v1/items/${ID}`;

async function confirmCancellation(
  page: Page,
  trigger: Locator,
  title: string,
) {
  const dialog = page.getByRole('dialog', { name: 'Cancel work?' });
  for (const dismissal of ['Close', 'Escape', 'Keep working']) {
    await trigger.click();
    await expect(dialog.getByText(title, { exact: true })).toBeVisible();
    await expect(dialog).toContainText(
      'Stop this task and keep its conversation in Results.',
    );
    if (dismissal === 'Escape') await page.keyboard.press('Escape');
    else
      await dialog
        .getByRole('button', { name: dismissal, exact: true })
        .click();
    await expect(dialog).toBeHidden();
  }
  await trigger.click();
  await dialog
    .getByRole('button', { name: 'Cancel work', exact: true })
    .click();
}

useE2eAdminBeforeEach();

test.beforeEach(async ({ request }) => {
  await resetCliSessions();
  const response = await request.post('/api/e2e/seed', {
    data: { action: 'seed-inbox-only' },
  });
  expect(response.ok()).toBe(true);
});

test.afterAll(async () => {
  await resetCliSessions();
});

test.describe('native Work mutation journeys', () => {
  test('opens populated listing and saves title and description durably', async ({
    page,
  }) => {
    await page.goto('/work?view=items');
    const row = page.getByRole('row').filter({ hasText: TITLE });
    await expect(row).toContainText('parked');
    await expect(row).toContainText('supersprinklesracing/sprinkles');
    await row.getByRole('link', { name: TITLE, exact: true }).click();
    await expect(page).toHaveURL(DETAIL);
    await expect(
      page.getByText('Implement durable storage.', { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('agent-turn')).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeDisabled();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('');
    await expect(save).toBeDisabled();
    await page
      .getByRole('textbox', { name: 'Title', exact: true })
      .fill('Persist native decisions');
    await page
      .getByRole('textbox', { name: 'Description', exact: true })
      .fill('Store the decision and its audit trail in Firestore.');
    await save.click();
    await expect(
      page.getByRole('heading', {
        name: 'Persist native decisions',
        exact: true,
      }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole('heading', {
        name: 'Persist native decisions',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByText('Store the decision and its audit trail in Firestore.', {
        exact: true,
      }),
    ).toBeVisible();
    await page.goto('/work?view=items');
    await expect(
      page.getByRole('row').filter({ hasText: 'Persist native decisions' }),
    ).toContainText('parked');
  });

  for (const choice of [
    'fresh fallback',
    'resume binding',
    'explicit fresh start',
  ]) {
    const resume = choice === 'resume binding';
    const fresh = choice === 'explicit fresh start';

    test(`reply persists a new conversation round with ${choice}`, async ({
      page,
      request,
    }) => {
      const response = await request.post('/api/e2e/seed', {
        data: { action: 'seed-inbox-only', resume: resume || fresh },
      });
      expect(response.ok()).toBe(true);
      await page.goto(DETAIL);
      await page.getByRole('button', { name: 'Reply', exact: true }).click();
      const reply = page
        .getByRole('dialog')
        .getByRole('button', { name: 'Send reply' });
      await expect(reply).toBeDisabled();
      await page
        .getByPlaceholder('Reply to the agent...')
        .fill('Use Firestore and retain the audit trail.');
      const newSession = page.getByRole('checkbox', {
        name: 'Start a new session',
      });
      await expect(newSession).not.toBeChecked();
      await newSession.setChecked(fresh);
      await reply.click();
      const queuedRound = page
        .getByRole('row')
        .filter({ hasText: `work:${ID}/r2` });
      // Admission is durable running state; this fixture has no provider start.
      await expect(
        queuedRound.getByRole('cell', { name: /^running\b/ }),
      ).toBeVisible();
      await expect(queuedRound.getByTestId('execution-status')).toHaveText(
        'Queued',
      );
      const timeline = page.getByRole('list', { name: 'Work milestones' });
      await expect(timeline.getByText('Session resume requested')).toHaveCount(
        resume ? 1 : 0,
      );
      await expect(
        timeline.getByText('Resumed the previous session'),
      ).toHaveCount(0);
      const confirmation = page.getByTestId('work-reply-confirmation');
      await expect(confirmation).toContainText(TITLE);
      await expect(confirmation.getByRole('status')).toHaveText(
        resume
          ? 'Reply admitted with a saved transcript. Resume will be attempted when the agent starts.'
          : fresh
            ? 'Reply admitted for a new session as requested.'
            : 'Reply admitted for a fresh session — no resumable transcript.',
      );
      await expect(page.getByPlaceholder('Reply to the agent...')).toHaveCount(
        0,
      );
      // The acknowledgement survives the Server Action refresh above. A full
      // document reload then proves the round itself is durable independently.
      await page.reload();
      await expect(
        page.getByText('Use Firestore and retain the audit trail.', {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page
          .getByRole('row')
          .filter({ hasText: `work:${ID}/r2` })
          .getByTestId('execution-status'),
      ).toHaveText('Queued');
      await expect(
        page.getByRole('button', { name: 'Reply', exact: true }),
      ).toHaveCount(0);
      const runs = await readNativeRuns();
      expect(runs).toHaveLength(2);
      const admitted = runs.find((run) => run.runId === `work:${ID}/r2`);
      expect(admitted).toMatchObject({
        state: 'running',
        queue: { state: 'queued' },
      });
      expect(admitted?.params).toMatchObject({
        mode: 'reply',
        reply: 'Use Firestore and retain the audit trail.',
        replyChannel: 'console',
        replyPrincipal: 'user:e2e-agent-lcars-admin',
      });
      expect(admitted?.params?.['resumeSessionId']).toBe(
        resume ? 'e2e-native-resume-session' : undefined,
      );
      expect(admitted?.params?.['resumeTranscriptGcsUri']).toBe(
        resume
          ? 'gs://demo-no-project/e2e-native-resume-session.jsonl'
          : undefined,
      );
    });
  }

  test('redispatches once, disables actions in flight, then cancels the queued run durably', async ({
    page,
  }) => {
    await page.goto(DETAIL);
    // Hold the real Server Action request at the browser boundary. Let it
    // reach the server after checking pending controls; never fake a result.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/work/*', async (route) => {
      if (route.request().headers()['next-action']) await held;
      await route.fallback();
    });
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    try {
      await expect(
        page.getByRole('button', { name: 'Retry', exact: true }),
      ).toBeDisabled();
      await expect(
        page.getByRole('button', { name: 'Cancel', exact: true }),
      ).toBeDisabled();
      await expect(
        page.getByRole('button', { name: 'Reply', exact: true }),
      ).toBeDisabled();
    } finally {
      release();
    }
    const queuedRound = page
      .getByRole('row')
      .filter({ hasText: `work:${ID}/r2` });
    // Admission is durable running state; this fixture has no provider start.
    await expect(
      queuedRound.getByRole('cell', { name: /^running\b/ }),
    ).toBeVisible();
    await expect(queuedRound.getByTestId('execution-status')).toHaveText(
      'Queued',
    );
    await page.reload();
    await expect(
      page
        .getByRole('row')
        .filter({ hasText: `work:${ID}/r2` })
        .getByTestId('execution-status'),
    ).toHaveText('Queued');
    await expect(
      page.getByRole('button', { name: 'Edit', exact: true }),
    ).toHaveCount(0);
    await confirmCancellation(
      page,
      page.getByRole('button', { name: 'Cancel', exact: true }),
      TITLE,
    );
    await expect(
      page
        .getByRole('row')
        .filter({ hasText: `work:${ID}/r2` })
        .getByRole('cell', { name: 'canceled', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole('row').filter({ hasText: `work:${ID}/r2` }),
    ).toContainText('canceled');
    await expect(
      page.getByRole('button', { name: 'Cancel', exact: true }),
    ).toHaveCount(0);
    await page.goto('/work?view=items');
    await expect(
      page.getByRole('row').filter({ hasText: TITLE }),
    ).toContainText('canceled');
    const runs = await readNativeRuns();
    expect(runs).toHaveLength(2);
    expect(runs.find((run) => run.runId === `work:${ID}/r2`)).toMatchObject({
      state: 'canceled',
    });
  });

  test('keeps a refused edit when a concurrent operator admits work', async ({
    baseURL,
    page,
    request,
  }) => {
    await page.goto(DETAIL);
    const edit = page.getByRole('button', { name: 'Edit', exact: true });
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    const description = page.getByRole('textbox', {
      name: 'Description',
      exact: true,
    });
    await edit.click();
    await title.fill('Refused title');
    await description.fill('Refused description');
    const admitted = await request.post(`${API}/reply`, {
      headers: workAdminHeaders(baseURL),
      data: { text: 'Other operator reply' },
    });
    expect(admitted.ok()).toBe(true);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(BUSY, { exact: true }).last()).toBeVisible();
    // The conflict refresh hides editing until the admitted run stops.
    const round = page.getByRole('row').filter({ hasText: `work:${ID}/r2` });
    await expect(round).toContainText('running');
    await expect(edit).toBeHidden();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Cancel work?' })
      .getByRole('button', { name: 'Cancel work', exact: true })
      .click();
    await expect(round).toContainText('canceled');
    await edit.click();
    await expect(title).toHaveValue('Refused title');
    await expect(description).toHaveValue('Refused description');
    await page.getByRole('button', { name: 'Cancel edit' }).click();
    await edit.click();
    await expect(title).toHaveValue(TITLE);
    await expect(description).toHaveValue('Implement durable storage.');
  });

  test('keeps a refused reply when a concurrent operator admits work', async ({
    baseURL,
    page,
    request,
  }) => {
    await page.goto(DETAIL);
    const respond = page.getByRole('button', { name: 'Reply', exact: true });
    await respond.click();
    await page
      .getByPlaceholder('Reply to the agent...')
      .fill('Keep this refused reply.');
    await page.keyboard.press('Escape');
    await expect(respond).toBeFocused();
    const admitted = await request.post(`${API}/reply`, {
      headers: workAdminHeaders(baseURL),
      data: { text: 'Other operator reply' },
    });
    expect(admitted.ok()).toBe(true);
    await respond.click();
    await expect(page.getByPlaceholder('Reply to the agent...')).toHaveValue(
      'Keep this refused reply.',
    );
    await page.getByRole('button', { name: 'Send reply' }).click();
    await expect(page.getByText(BUSY, { exact: true }).last()).toBeVisible();
    await expect(page.getByTestId('work-reply-confirmation')).toHaveCount(0);
    await expect(page.getByPlaceholder('Reply to the agent...')).toHaveValue(
      'Keep this refused reply.',
    );
    await page.reload();
    await expect(
      page.getByRole('heading', { name: TITLE, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Other operator reply', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Keep this refused reply.', { exact: true }),
    ).toHaveCount(0);
    expect(await readNativeRuns()).toHaveLength(2);
  });

  test('a confirmation left open cannot cancel a later round', async ({
    baseURL,
    page,
    request,
  }) => {
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Cancel work?' });
    await expect(dialog).toBeVisible();
    const admitted = await request.post(`${API}/reply`, {
      headers: workAdminHeaders(baseURL),
      data: { text: 'Other operator reply' },
    });
    expect(admitted.ok()).toBe(true);
    await dialog.getByRole('button', { name: 'Cancel work' }).click();
    await expect(
      page.getByText('The work has changed.', { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Keep working' }),
    ).toBeEnabled();
    await page.reload();
    await expect(
      page
        .getByRole('row')
        .filter({ hasText: `work:${ID}/r2` })
        .getByTestId('execution-status'),
    ).toHaveText('Queued');
  });

  test('rejects stale redispatch after another operator cancels', async ({
    baseURL,
    page,
    request,
  }) => {
    await page.goto(DETAIL);
    await expect(
      page.getByRole('button', { name: 'Retry', exact: true }),
    ).toBeVisible();
    const canceled = await request.post(`${API}/cancel`, {
      headers: workAdminHeaders(baseURL),
    });
    expect(canceled.ok()).toBe(true);
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(
      page.getByText('only a parked or failed item can be redispatched'),
    ).toBeVisible();
    await expect(page.getByText('parked', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('canceled', { exact: true })).toBeVisible();
    expect(await readNativeRuns()).toHaveLength(1);
  });

  test('rejects a Server Action after operator authority is lost without changing the item', async ({
    page,
  }) => {
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page
      .getByRole('textbox', { name: 'Title', exact: true })
      .fill('Unauthorized edit');
    await page.route('**/*', async (route) => {
      await route.continue({
        headers: {
          ...route.request().headers(),
          'X-e2e-auth-user': 'ungranted-admin',
        },
      });
    });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(
      page.getByText('work.operator scope required', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('textbox', { name: 'Title', exact: true }),
    ).toHaveValue('Unauthorized edit');
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('heading', { name: TITLE, exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText('Your GitHub login has no work grant.'),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Edit', exact: true }),
    ).toHaveCount(0);
    await page.unrouteAll();
    await page.route('**/*', (route) =>
      route.continue({
        headers: { ...route.request().headers(), ...WORK_ADMIN_HEADERS },
      }),
    );
    await page.reload();
    await expect(
      page.getByRole('heading', { name: TITLE, exact: true }),
    ).toBeVisible();
    await expect(page.getByText('parked', { exact: true })).toBeVisible();
  });

  test('lists stored tracker issues on /work/issues and dispatches a GitHub issue to its task detail route', async ({
    page,
    request,
  }) => {
    const response = await request.post('/api/e2e/seed', {
      data: { action: 'seed-populated' },
    });
    expect(response.ok()).toBe(true);
    await page.goto('/work?view=items');
    await page
      .getByRole('navigation', { name: 'Work pages' })
      .getByRole('link', { name: 'Issue sources', exact: true })
      .click();
    await expect(page).toHaveURL('/work/issues');
    await expect(
      page.getByRole('heading', {
        name: 'Issue sources',
        level: 1,
        exact: true,
      }),
    ).toBeVisible();
    const issueRow = page.getByTestId(
      'issue-source-supersprinklesracing/sprinkles#9004',
    );
    await expect(
      issueRow.getByRole('link', {
        name: 'supersprinklesracing/sprinkles#9004 · Verify the session-cost budget alert after the next deploy',
        exact: true,
      }),
    ).toBeVisible();
    await issueRow.getByRole('button', { name: 'Start from issue' }).click();
    await expect(
      page.getByRole('dialog').getByLabel('Description', { exact: true }),
    ).toHaveValue(/sprinkles\/issues\/9004/);
    await page.keyboard.press('Escape');
    await issueRow.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page).toHaveURL('/task/supersprinklesracing/sprinkles/9004');
    await expect(
      page.getByText('supersprinklesracing/sprinkles#9004/r1', {
        exact: false,
      }),
    ).toBeVisible();
  });
});

test('Developer workspace starts a request in a dialog and opens the admitted conversation', async ({
  page,
}) => {
  await page.goto('/work');
  const start = page.getByRole('button', { name: 'New work' });
  await start.click();
  const compose = page.getByRole('dialog', { name: 'New work' });
  await expect(compose.getByLabel('Description')).toBeFocused();
  await compose
    .getByLabel('Description', { exact: true })
    .fill('Review the session archive for missing labels');
  const preview = compose.getByTestId('quick-task-preview');
  await expect(preview).toBeHidden();
  await compose.getByText('Preview request').click();
  await expect(preview).toContainText('Review the session archive');
  await compose.getByText('Preview request').click();
  await compose.getByRole('radio', { name: 'Read-only report' }).check();
  await page.keyboard.press('Escape');
  await expect(start).toBeFocused();
  await start.click();
  await expect(compose.getByLabel('Description')).toHaveValue(
    'Review the session archive for missing labels',
  );
  await expect(
    compose.getByRole('radio', { name: 'Read-only report' }),
  ).toBeChecked();
  await compose.getByRole('button', { name: 'Start report' }).click();
  await expect(page).toHaveURL(/\/work\?focus=/);
  const selected = page.getByRole('region', { name: 'Selected work' });
  await expect(
    selected.getByRole('heading', {
      name: 'Review the session archive for missing labels',
    }),
  ).toBeVisible();
  await expect(selected.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(
    selected.getByRole('textbox', { name: 'Reply to the agent' }),
  ).toHaveCount(0);
  await confirmCancellation(
    page,
    selected.getByRole('button', { name: 'Cancel' }),
    'Review the session archive for missing labels',
  );
  await expect(selected.getByText('Canceled', { exact: true })).toBeVisible();
});

test('Developer workspace uses wide viewports without squeezing the conversation or hiding actions', async ({
  page,
  request,
  baseURL,
}) => {
  const updated = await request.patch(API, {
    headers: workAdminHeaders(baseURL),
    data: {
      title: TITLE,
      description: Array.from(
        { length: 40 },
        (_, index) =>
          `Step ${index + 1}: preserve the decision and its audit trail before changing storage.`,
      ).join('\n\n'),
    },
  });
  expect(updated.ok()).toBe(true);
  await page.goto(`/work?focus=${ID}`);
  const task = page.getByRole('region', { name: 'Selected work' });
  const conversation = task.getByRole('region', {
    name: 'Conversation',
    exact: true,
  });
  const status = task.getByRole('complementary', {
    name: 'Current status and actions',
  });
  await expect(
    task.getByRole('heading', { name: TITLE, exact: true }),
  ).toBeVisible();
  const wideWorkspace =
    72 *
    (await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).fontSize),
    ));
  for (const width of [2870, 1920, 1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const [taskBounds, conversationBounds, statusBounds, backBounds] =
      await Promise.all([
        task.boundingBox(),
        conversation.boundingBox(),
        status.boundingBox(),
        page.getByRole('link', { name: /Back to work/ }).boundingBox(),
      ]);
    expect(taskBounds).not.toBeNull();
    expect(conversationBounds).not.toBeNull();
    expect(statusBounds).not.toBeNull();
    expect(backBounds).not.toBeNull();
    if (!taskBounds || !conversationBounds || !statusBounds || !backBounds)
      throw new Error('The resolved task layout must have measurable bounds');
    expect(Math.abs(taskBounds.x - backBounds.x)).toBeLessThanOrEqual(1);
    expect(taskBounds.x + taskBounds.width).toBeGreaterThan(width - 40);
    if (taskBounds.width >= wideWorkspace) {
      expect(conversationBounds.width).toBeGreaterThan(taskBounds.width / 2);
      expect(statusBounds.x).toBeGreaterThanOrEqual(
        conversationBounds.x + conversationBounds.width,
      );
      expect(
        Math.abs(statusBounds.y - conversationBounds.y),
      ).toBeLessThanOrEqual(1);
      expect(statusBounds.width).toBeGreaterThanOrEqual(320);
      expect(statusBounds.width).toBeLessThanOrEqual(384);
      await expect(
        conversation.getByRole('heading', {
          name: 'Conversation',
          exact: true,
        }),
      ).toBeInViewport();
    } else {
      expect(conversationBounds.y).toBeGreaterThanOrEqual(
        statusBounds.y + statusBounds.height,
      );
      await expect(status).toHaveCSS('position', 'static');
    }
    const round = conversation
      .getByRole('list', { name: 'Conversation' })
      .getByRole('listitem')
      .first();
    const [requestBounds, responseBounds] = await Promise.all([
      round.locator('.thread-request').boundingBox(),
      round.getByTestId('agent-turn').boundingBox(),
    ]);
    expect(requestBounds).not.toBeNull();
    expect(responseBounds).not.toBeNull();
    if (!requestBounds || !responseBounds)
      throw new Error('Both conversation turns must have measurable bounds');
    expect(responseBounds.y).toBeGreaterThanOrEqual(
      requestBounds.y + requestBounds.height,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await expect(
      status.getByRole('button', { name: 'Reply', exact: true }),
    ).toBeVisible();
  }
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(status).toHaveAttribute('data-sticky', 'true');
  await page.evaluate(() => window.scrollTo(0, 1500));
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(1000);
  await expect
    .poll(async () => (await status.boundingBox())?.y)
    .toBeGreaterThanOrEqual(0);
  await expect
    .poll(async () => (await status.boundingBox())?.y)
    .toBeLessThanOrEqual(32);
  const reply = status.getByRole('button', { name: 'Reply', exact: true });
  await expect(reply).toBeInViewport();
  await page.setViewportSize({ width: 1920, height: 180 });
  await expect(status).toHaveCSS('position', 'static');
  await reply.scrollIntoViewIfNeeded();
  await expect(reply).toBeInViewport();
  await reply.click();
  await expect(
    page.getByRole('dialog', { name: 'Reply', exact: true }),
  ).toBeVisible();
});

test('Developer workspace keeps phone controls compact and reachable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`/work?focus=${ID}&repo=supersprinklesracing%2Fsprinkles`);
  const pages = page.getByRole('navigation', { name: 'Work pages' });
  await expect(
    pages.getByRole('link', { name: 'Items', exact: true }),
  ).toBeHidden();
  await pages.getByRole('button', { name: 'Work pages · Home' }).click();
  await expect(
    pages.getByRole('link', { name: 'Items', exact: true }),
  ).toBeVisible();
  await pages.getByRole('button', { name: 'Work pages · Home' }).click();
  const repository = page.getByRole('combobox', {
    name: 'Repository',
    exact: true,
  });
  await expect(repository).toBeHidden();
  const scope = page.getByRole('button', { name: 'Overview · sprinkles' });
  await scope.focus();
  await page.keyboard.press('Enter');
  await expect(repository).toBeVisible();
  await expect(
    page
      .getByRole('navigation', { name: 'Recent work' })
      .getByRole('link', { name: 'Needs you' }),
  ).toBeVisible();
  await scope.click();
  const heading = page.getByRole('heading', { name: TITLE, exact: true });
  await expect(heading).toBeInViewport();
  expect((await heading.boundingBox())?.y).toBeLessThan(400);
  await expect(
    page.getByRole('button', { name: 'New work', exact: true }),
  ).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('Developer workspace expands the complete current update in place', async ({
  page,
}) => {
  const qualification =
    'Not verified: the fleet deployment still needs an operator check.';
  await seedNativeHandoff(
    'Progress recorded with the full audit trail. '.repeat(70) + qualification,
  );
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto(`/work?focus=${ID}`);
  const status = page.getByRole('complementary', {
    name: 'Current status and actions',
  });
  const summary = status.locator('.desk-summary');
  await expect(summary).not.toHaveAttribute('open', '');
  await summary.getByText('Show full update', { exact: true }).click();
  await expect(summary).toHaveAttribute('open', '');
  await expect(summary.locator('.desk-summary__body')).toContainText(
    qualification,
  );
  await expect(status).toHaveCSS('position', 'static');
  await summary.locator('.desk-summary__body').evaluate((element) => {
    if (element.scrollHeight > element.clientHeight)
      throw new Error('Expanded update is still clipped');
  });
  await summary.getByText('Show less', { exact: true }).click();
  await expect(summary).not.toHaveAttribute('open', '');
  await expect(status).toHaveCSS('position', 'sticky');
});

test('Developer workspace keeps a new question in view when reloading above the conversation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`/work?focus=${ID}`);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            sessionStorage.getItem(
              'work:reading:task:' +
                new URLSearchParams(location.search).get('focus'),
            ) ?? '{}',
          ).y,
      ),
    )
    .toBe(0);
  const prompt = 'Review the new decision';
  const cleanup = await seedQuestion({
    requestId: 'arriving-question',
    prompt,
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'arriving-question',
        catalogId: 'lcars.jlapenna.net:question/v1',
        components: [
          { id: 'root', component: 'Column', children: ['notes', 'approve'] },
          {
            id: 'notes',
            component: 'TextField',
            label: 'New decision notes',
            value: { '@path': '/notes' },
          },
          { id: 'approve-label', component: 'Text', text: 'Approve' },
          {
            id: 'approve',
            component: 'Button',
            variant: 'primary',
            child: 'approve-label',
            action: { event: { name: 'approve' } },
          },
        ],
      },
    },
  });
  try {
    await page.reload();
    await expect(page.getByRole('form', { name: prompt })).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(
      page.getByRole('textbox', { name: 'New decision notes' }),
    ).toBeInViewport();
  } finally {
    await cleanup();
  }
});

test('Developer workspace renders form replies and preserves earlier reading across refresh', async ({
  page,
  request,
  baseURL,
}) => {
  const headers = workAdminHeaders(baseURL);
  const description =
    'Preserve the audit trail before changing storage.\n\n'.repeat(60);
  expect(
    (
      await request.patch(API, { headers, data: { title: TITLE, description } })
    ).ok(),
  ).toBe(true);
  const answer = JSON.stringify({
    question: 'Release the hold?',
    action: 'approve_plan',
    values: {
      hold: 'Release the hold and let it merge',
      keepAudit: true,
      count: 0,
    },
  });
  expect(
    (
      await request.post(`${API}/reply`, { headers, data: { text: answer } })
    ).ok(),
  ).toBe(true);
  expect(
    (await request.post(`${API}/cancel`, { headers, data: {} })).ok(),
  ).toBe(true);
  const url = `/work?focus=${ID}`;
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto(url);
  const latest = page.locator('#latest-turn');
  await expect(latest).toBeInViewport();
  await expect(
    latest.getByText('Release the hold and let it merge', { exact: true }),
  ).toBeVisible();
  await expect(latest.getByText('Approve plan', { exact: true })).toBeVisible();
  await expect(latest.getByText('Yes', { exact: true })).toBeVisible();
  await expect(latest).not.toContainText('"values"');
  await page.evaluate(() => window.scrollTo(0, 700));
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            sessionStorage.getItem(
              'work:reading:task:' +
                new URLSearchParams(location.search).get('focus'),
            ) ?? '{}',
          ).y,
      ),
    )
    .toBe(700);
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeCloseTo(700, 0);
  // A locator click would scroll to the offscreen header before refreshing.
  // Invoke the real handler without changing the position being tested.
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().headers()['rsc'] === '1' &&
        new URL(response.url()).pathname === '/work',
    ),
    page
      .getByRole('button', { name: 'Refresh', exact: true })
      .evaluate((button) => {
        if (!(button instanceof HTMLButtonElement))
          throw new Error('Refresh control must be a button');
        button.click();
      }),
  ]);
  await expect(
    page.getByRole('button', { name: 'Refresh', exact: true }),
  ).toBeEnabled();
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeCloseTo(700, 0);
  await page.goto(url + '#conversation-start');
  await expect(
    page.getByRole('heading', { name: 'Conversation', exact: true }),
  ).toBeInViewport();
  await page.goto(DETAIL);
  const history = page.getByTestId('task-detail-history');
  await expect(
    history.getByText('Release the hold and let it merge', { exact: true }),
  ).toBeVisible();
  const original = history
    .locator('details')
    .filter({ has: page.locator('summary', { hasText: 'Original reply' }) });
  await expect(original.locator('pre')).toBeHidden();
  await original.locator('summary').click();
  await expect(original.locator('pre')).toContainText('"values"');
});

test('Developer workspace gives an interactive screen the full workspace on a wide display', async ({
  page,
}) => {
  const prompt = 'Approve the migration plan';
  const cleanup = await seedQuestion({
    requestId: 'wide-plan',
    prompt,
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'wide-plan',
        catalogId: 'lcars.jlapenna.net:question/v1',
        components: [
          {
            id: 'root',
            component: 'Column',
            children: ['note', 'notes', 'approve'],
          },
          {
            id: 'note',
            component: 'Text',
            text: 'Review the complete migration plan.',
          },
          {
            id: 'notes',
            component: 'TextField',
            label: 'Notes',
            value: { '@path': '/notes' },
          },
          { id: 'approve-label', component: 'Text', text: 'Approve plan' },
          {
            id: 'approve',
            component: 'Button',
            variant: 'primary',
            child: 'approve-label',
            action: { event: { name: 'approve' } },
          },
        ],
      },
    },
  });
  try {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto(`/work?focus=${ID}`);
    const form = page.getByRole('form', { name: prompt });
    await expect(form).toBeVisible();
    const bounds = await form.boundingBox();
    expect(bounds?.width).toBeGreaterThan(1200);
    await expect(
      page.getByRole('complementary', { name: 'Current status and actions' }),
    ).toHaveCSS('position', 'static');
    await expect(
      form.getByRole('button', { name: 'Approve plan' }),
    ).toBeEnabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Cancel work?', exact: true })
      .getByRole('button', { name: 'Cancel work', exact: true })
      .click();
    const status = page.getByRole('complementary', {
      name: 'Current status and actions',
    });
    await expect(status.getByText('Canceled', { exact: true })).toBeVisible();
    // Cancellation retires unanswered forms, rather than disabling them.
    await expect(form).toHaveCount(0);
    const statusBounds = await status.boundingBox();
    const historyBounds = await page
      .getByRole('region', { name: 'Conversation', exact: true })
      .boundingBox();
    expect(statusBounds).not.toBeNull();
    expect(historyBounds).not.toBeNull();
    if (!statusBounds || !historyBounds)
      throw new Error('Status and conversation must have measurable bounds');
    expect(historyBounds.x + historyBounds.width).toBeLessThanOrEqual(
      statusBounds.x,
    );
  } finally {
    await cleanup();
  }
});

for (const width of [390, 1280, 1920]) {
  test(`Developer workspace answers a parked question in place at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/work');
    const threads = page.getByRole('region', { name: 'Continue work' });
    await expect(
      page.getByRole('region', { name: 'Selected work' }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'New work' }),
    ).toBeInViewport();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expect(
      threads.getByText('Should native decisions use Firestore or GitHub?'),
    ).toBeInViewport();
    await threads
      .getByRole('link', { name: /Choose native decision storage/ })
      .click();
    const selected = page.getByRole('region', { name: 'Selected work' });
    await expect(selected.getByTestId('agent-turn')).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    await expect(
      selected.getByRole('link', { name: /Full details/ }),
    ).toHaveAttribute('href', DETAIL);
    await expect(selected.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await selected.getByRole('button', { name: 'Reply', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Reply' });
    await expect(dialog).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    await dialog
      .getByPlaceholder('Reply to the agent...')
      .fill('Store it in Firestore.');
    await dialog.getByRole('button', { name: 'Send reply' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      selected.getByText('Store it in Firestore.', { exact: true }),
    ).toBeVisible();
    await expect(
      selected.getByRole('button', { name: 'Cancel' }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.getByRole('link', { name: /Back to work/ }).click();
    await expect(
      threads.getByRole('heading', { name: 'In progress', exact: false }),
    ).toBeVisible();
  });
}

test('Developer workspace follows a scoped conversation across rounds', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/work');
  const pane = page.getByRole('region', { name: 'Selected work' });
  await expect(pane).toHaveCount(0);
  const repo = 'supersprinklesracing/sprinkles';
  await page
    .getByRole('combobox', { name: 'Repository', exact: true })
    .selectOption(repo);
  await expect(page.getByRole('heading', { name: repo })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Recent work' })
    .getByRole('link', { name: 'Needs you', exact: true })
    .click();
  await expect(page).toHaveURL(/queue=review/);
  await page
    .getByRole('link', { name: /Choose native decision storage/ })
    .click();
  const history = pane.getByRole('list', { name: 'Conversation' });
  await expect(history).toContainText('Implement durable storage.');
  await page.getByLabel('Advance after resolving').uncheck();
  await pane.getByRole('button', { name: 'Reply', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Reply to the agent' })
    .fill('Preserve the audit trail.');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(history.getByRole('listitem')).toHaveCount(2);
  await expect(history).toContainText('Preserve the audit trail.');
  await expect(pane.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Back to Needs you', exact: false }),
  ).toHaveAttribute(
    'href',
    '/work?repo=supersprinklesracing%2Fsprinkles&queue=review',
  );
  const jumps = pane.getByRole('navigation', { name: 'Within this task' });
  await jumps.getByRole('link', { name: 'Latest turn' }).click();
  await expect(history.getByRole('listitem').last()).toBeInViewport();
  await jumps.getByRole('link', { name: 'Request' }).click();
  await expect(history.getByRole('listitem').first()).toBeInViewport();
  await pane.getByRole('link', { name: 'Repository' }).click();
  await expect(
    page.getByRole('heading', { name: /In progress/ }),
  ).toBeVisible();
});

test('Developer workspace retains delivery evidence and links repository output', async ({
  page,
  request,
}) => {
  const seeded = await request.post('/api/e2e/seed', {
    data: { action: 'seed-inbox', resume: true },
  });
  expect(seeded.ok()).toBe(true);
  const { ref } = await seedDetailNavigationEvidence();
  const review = ref + '#pullrequestreview-123';
  await seedRelatedReview(review);
  await seedTaskDelivery();
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/work');
  const pane = page.getByRole('region', { name: 'Selected work' });
  await page
    .getByRole('link', { name: /Choose native decision storage/ })
    .click();
  await expect(
    pane.getByRole('link', { name: /Open review on/ }),
  ).toHaveAttribute('href', review);
  await expect(
    pane.getByRole('link', { name: /^supersprinklesracing\/sprinkles#9420/ }),
  ).toHaveAttribute('href', ref);
  await expect(pane.getByRole('list', { name: 'Conversation' })).toBeVisible();
  await expect(pane.getByText('Open · Checks running')).toBeVisible();
  await pane.getByRole('link', { name: 'Progress', exact: true }).click();
  const progress = pane.getByRole('region', { name: 'Progress', exact: true });
  await expect(
    progress.getByRole('heading', { name: 'Progress', exact: true }),
  ).toBeInViewport();
  await expect(
    pane.getByRole('button', { name: 'Verify deployment' }),
  ).toHaveCount(0);
  await pane.getByRole('button', { name: 'Start from PR' }).click();
  const draft = page
    .getByRole('dialog')
    .getByLabel('Description', { exact: true });
  await expect(draft).toHaveValue(/sprinkles\/pull\/9420/);
  await draft.fill('My edited request');
  await page.keyboard.press('Escape');
  await pane.getByRole('button', { name: 'Start from PR' }).click();
  await expect(draft).toHaveValue('My edited request');
  await page.keyboard.press('Escape');
  await seedTaskDelivery(true);
  await page.reload();
  await expect(pane.getByText('Merged', { exact: true })).toBeVisible();
  await expect(
    progress.getByRole('list', { name: 'Pull request stages' }),
  ).toContainText('Unverified');
  await expect(
    pane.getByRole('button', { name: 'Verify deployment' }),
  ).toBeVisible();
  await pane.getByText('Checks (1)').click();
  await expect(pane.getByRole('link', { name: 'Storage tests' })).toBeVisible();
  await expect(
    pane.getByRole('link', { name: /^supersprinklesracing\/sprinkles#9420/ }),
  ).toHaveAttribute('href', ref);
  await page.getByRole('link', { name: /Back to work/ }).click();
  await expect(
    page.getByRole('link', { name: /Other repository native decision/ }),
  ).toBeVisible();
  await page
    .getByRole('combobox', { name: 'Repository', exact: true })
    .selectOption('supersprinklesracing/sprinkles');
  const linked = page.getByRole('region', { name: 'Linked pull requests' });
  await linked.getByText('Linked pull requests').click();
  await expect(linked.getByRole('link')).toHaveAttribute('href', ref);
  await expect(page.getByText('Other repository native decision')).toHaveCount(
    0,
  );
});

test('Developer workspace answers GitHub without leaving the conversation', async ({
  page,
  request,
}) => {
  expect(
    (
      await request.post('/api/e2e/seed', {
        data: { action: 'seed-inbox', resume: true },
      })
    ).ok(),
  ).toBe(true);
  await page.goto('/work?queue=review');
  await page.getByRole('link', { name: /sprinkles#9001/ }).click();
  const pane = page.getByRole('region', { name: 'Selected work' });
  await expect(pane).toContainText('Which retention window?');
  await page.getByLabel('Advance after resolving').uncheck();
  await pane
    .getByRole('button', { name: 'Reply on GitHub', exact: true })
    .click();
  await page
    .getByRole('textbox', { name: 'GitHub comment' })
    .fill('Use thirty days and retain the audit trail.');
  await page
    .getByRole('button', { name: 'Post and hand off to claude', exact: true })
    .click();
  await expect(
    pane.getByRole('status').filter({ hasText: 'Dispatched claude' }),
  ).toBeVisible();
  expect((await readTaskAdmission(9001)).run?.params).toMatchObject({
    mode: 'reply',
    reply: 'Use thirty days and retain the audit trail.',
  });
  await expect(page).toHaveURL(/queue=review&focus=.*%239001/);
});

test('Developer workspace works through Needs you and preserves the selected row', async ({
  page,
  request,
}) => {
  expect(
    (
      await request.post('/api/e2e/seed', {
        data: { action: 'seed-inbox', resume: true },
      })
    ).ok(),
  ).toBe(true);
  await page.goto('/work?queue=review');
  const row = page.getByRole('link', {
    name: /Choose native decision storage/,
  });
  await row.click();
  const triage = page.getByRole('navigation', {
    name: 'Work through Needs you',
  });
  await expect(triage.getByRole('button', { name: /Next/ })).toBeEnabled();
  await page.keyboard.press('j');
  await expect(page).not.toHaveURL(new RegExp(ID));
  const next = page.url();
  await expect(
    page.getByRole('heading', { name: 'Other repository native decision' }),
  ).toBeVisible();
  await page.keyboard.press('k');
  await expect(page).toHaveURL(new RegExp(ID));
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Reply to the agent' })
    .pressSequentially('Keep j and k in the reply.');
  await expect(page).toHaveURL(new RegExp(ID));
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page).toHaveURL(next);
  await page.getByRole('link', { name: /Back to Needs you/ }).click();
  await expect(page.locator('.desk-row:focus')).toHaveAttribute(
    'href',
    new URL(next).pathname + new URL(next).search,
  );
});

test('Developer workspace opens a failed check in a fix draft on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedTaskDelivery(false, true);
  await page.goto('/work?focus=supersprinklesracing%2Fsprinkles%239420');
  await expect(
    page.getByRole('link', { name: 'Inspect failure ↗', exact: true }),
  ).toHaveAttribute('href', /runs\/42/);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  const requestFix = page.getByRole('button', {
    name: 'Request a fix',
    exact: true,
  });
  await expect(requestFix).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: 'Start from PR', exact: true }),
  ).toHaveCount(0);
  await requestFix.click();
  await expect(
    page.getByRole('dialog').getByLabel('Description', { exact: true }),
  ).toHaveValue(/sprinkles#9420[\s\S]*Storage tests/);
});
