import { expect, type Page, test } from '@playwright/test';

import { E2E_ITEM_NUMBERS, resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  readNativeRuns,
  seedNativeHandoff,
  seedQuestion,
  workAdminHeaders,
} from './util/native-work';

/** The decision list is full width until a decision is selected
 * (design/fleet-console.html); open the first row's detail. */
async function openFirstDecision(page: Page) {
  await page.locator('.decision-row').first().getByRole('link').first().click();
  await expect(page).toHaveURL(/item=/);
}

const ID = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const KEY = `work:${ID}`;
const OTHER_KEY = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3H';
const SELECTED = `/inbox?item=${encodeURIComponent(KEY)}`;

function upgradeScreen(prompt: string) {
  const button = (name: string, text: string, variant: string) => [
    { id: `${name}-label`, component: 'Text', text },
    {
      id: name,
      component: 'Button',
      variant,
      child: `${name}-label`,
      action: { event: { name } },
    },
  ];
  return {
    requestId: 'upgrade',
    prompt,
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'upgrade',
        catalogId: 'lcars.jlapenna.net:question/v1',
        components: [
          {
            id: 'root',
            component: 'Column',
            children: [
              'why',
              'paths',
              'command',
              'path',
              'hours',
              'notes',
              'actions',
            ],
          },
          {
            id: 'why',
            component: 'Text',
            text: '9.0 will not start on a 7.0 data directory.',
          },
          {
            id: 'paths',
            component: 'Comparison',
            rows: [
              { label: 'Step through 8.0', detail: 'Keeps the data.' },
              { label: 'Start fresh', detail: 'Deletes the data.' },
            ],
          },
          {
            id: 'command',
            component: 'Code',
            text: 'mongod --dbpath /data/db --upgrade-check --verbose --quiet',
          },
          {
            id: 'path',
            component: 'ChoicePicker',
            label: 'When',
            options: ['Now', 'This weekend'].map((value) => ({
              label: value,
              value,
            })),
            value: { '@path': '/when' },
            '@checks': [
              {
                condition: {
                  '@call': 'required',
                  args: { value: { '@path': '/when' } },
                },
              },
            ],
          },
          {
            id: 'hours',
            component: 'TextField',
            variant: 'number',
            label: 'Hours of downtime',
            value: { '@path': '/hours' },
          },
          {
            id: 'notes',
            component: 'TextField',
            label: 'Notes',
            value: { '@path': '/notes' },
          },
          { id: 'actions', component: 'Row', children: ['step', 'fresh'] },
          ...button('step', 'Step through 8.0', 'primary'),
          ...button('fresh', 'Start fresh', 'default'),
        ],
      },
    },
  };
}

useE2eAdminBeforeEach();

test.beforeEach(async ({ request }) => {
  await resetCliSessions();
  const seeded = await request.post('/api/e2e/seed', {
    data: { action: 'seed-inbox' },
  });
  expect(seeded.ok()).toBe(true);
});

test.afterAll(async () => {
  await resetCliSessions();
});

test.describe('native and GitHub human decisions', () => {
  for (const { ask, controls, clicked, reply } of [
    {
      ask: 'Choose where to store native decisions.',
      controls: 'Human option: Use Firestore\nHuman option: Use GitHub',
      clicked: 'Use Firestore',
      reply: 'Selected: Use Firestore',
    },
    {
      ask: 'Approve the staging cutover.',
      controls: 'Human approval: Approve staging',
      clicked: 'Approve staging',
      reply: 'Approved: Approve staging',
    },
  ]) {
    test(`answers the agent's handoff with one click: ${clicked}`, async ({
      page,
    }) => {
      await seedNativeHandoff(
        `Human ask: ${ask}\n${controls}\n\nAgent context.`,
      );
      await page.goto('/inbox');
      const row = page.getByTestId(`queue-row-${KEY}`);
      await expect(row).toContainText(ask);
      await row.getByRole('link').click();
      const detail = page.getByTestId('native-decision-detail');
      await expect(detail.getByLabel('Human ask')).toHaveText(ask);
      await detail.getByRole('button', { name: clicked, exact: true }).click();
      await expect(
        page.getByTestId('native-reply-confirmation').getByRole('status'),
      ).toHaveText(/Reply admitted/);
      await expect(row).toHaveCount(0);
      const runs = await readNativeRuns();
      expect(runs).toHaveLength(2);
      expect(
        runs.find((run) => run.params?.['mode'] === 'reply')?.params,
      ).toMatchObject({
        reply: `${reply}\n\nFor this request: ${ask}`,
        replyExpectedParkedRunId: `${KEY}/r1`,
      });
    });
  }

  for (const width of [390, 1280]) {
    test(`answers an interactive screen in place at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const prompt = 'How should the database get from 7.0 to 9.0?';
      await seedNativeHandoff(`Human ask: ${prompt}\n\nAgent context.`);
      const cleanup = await seedQuestion(upgradeScreen(prompt));
      try {
        await page.goto(SELECTED);
        const form = page.getByRole('form', { name: prompt });
        await expect(form).toBeVisible();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        // The question replaces the repeated heading above the handoff.
        await expect(
          page.getByTestId('native-decision-detail').getByLabel('Human ask'),
        ).toHaveCount(0);
        await expect(form.getByText('Deletes the data.')).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await testInfo.attach(`interactive-screen-${width}`, {
          body: await page.getByTestId('native-decision-detail').screenshot(),
          contentType: 'image/png',
        });
        await form.getByLabel('Notes').fill('Do it on Sunday');
        await form.getByLabel('Notes').press('Enter');
        expect(await readNativeRuns()).toHaveLength(1);
        // The browser reports a half-typed number as blank. Never drop it.
        const hours = form.getByLabel('Hours of downtime');
        await hours.pressSequentially('1e');
        await form.getByRole('button', { name: 'Start fresh' }).click();
        await expect(form.getByRole('alert')).toHaveText(
          'Check Hours of downtime.',
        );
        expect(await readNativeRuns()).toHaveLength(1);
        await hours.fill('2');
        await form.getByRole('button', { name: 'Start fresh' }).click();
        await expect.poll(async () => (await readNativeRuns()).length).toBe(2);
        const reply = (await readNativeRuns()).find(
          (run) => run.params?.['mode'] === 'reply',
        );
        expect(JSON.parse(String(reply?.params?.['reply']))).toEqual({
          question: prompt,
          action: 'fresh',
          values: { hours: 2, notes: 'Do it on Sunday' },
        });
      } finally {
        await cleanup();
      }
    });
  }

  test('joins native parks with one GitHub decision and leaves deploy waits out', async ({
    page,
  }) => {
    await page.goto('/inbox');
    await expect(page.getByTestId(`queue-row-${KEY}`)).toBeVisible();
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`),
    ).toHaveCount(1);
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.postDeploy}`),
    ).toHaveCount(0);
    await page
      .getByRole('textbox', { name: 'Search the Inbox' })
      .fill('Choose native');
    const row = page.getByTestId(`queue-row-${KEY}`);
    await expect(row).toContainText('supersprinklesracing/sprinkles');
    await expect(row).toContainText(KEY);
    await expect(row.locator('time')).toHaveAttribute('datetime', /T/);
    await expect(row).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    await row.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`item=work%3A${ID}`));
    const detail = page.getByTestId('native-decision-detail');
    await expect(detail.getByText('Choose Firestore or GitHub')).toBeHidden();
    await detail
      .getByText('Earlier handoff · AI summary', { exact: true })
      .click();
    const summary = detail.getByRole('region', { name: 'Human work summary' });
    await expect(summary.getByRole('listitem')).toHaveCount(2);
    await expect(summary).toContainText('Choose Firestore or GitHub');
    await expect(detail).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    // The summary's title is the preview's one link to the item page.
    await expect(
      detail.getByTestId('item-summary').getByRole('link').first(),
    ).toHaveAttribute('href', `/work/${ID}`);
    await expect(
      detail.getByRole('button', { name: 'Reply', exact: true }),
    ).toBeDisabled();
    await expect(
      detail.getByRole('button', { name: /GitHub|Close|Assign|Retry/ }),
    ).toHaveCount(0);
    await page.goto('/inbox');
    await expect(page.getByTestId(`queue-row-${OTHER_KEY}`)).toBeVisible();
    await page.goto('/inbox?repo=supersprinklesracing%2Fsprinkles');
    await expect(page.getByTestId(`queue-row-${KEY}`)).toBeVisible();
    await expect(page.getByTestId(`queue-row-${OTHER_KEY}`)).toHaveCount(0);
    await page.goto(
      '/inbox?repo=supersprinklesracing%2Fsprinkles&item=' +
        encodeURIComponent(OTHER_KEY),
    );
    await expect(page.getByTestId('native-decision-detail')).toHaveCount(0);
  });

  test('admits a reply once, reports a fresh session, and removes the answered decision', async ({
    page,
  }) => {
    await page.goto(SELECTED);
    const detail = page.getByTestId('native-decision-detail');
    await detail
      .getByRole('textbox', { name: 'Reply to the agent' })
      .fill('Use Firestore.');
    await detail.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(
      page.getByTestId('native-reply-confirmation').getByRole('status'),
    ).toHaveText(/Reply admitted for a fresh session/);
    await expect(page.getByTestId(`queue-row-${KEY}`)).toHaveCount(0);
    await expect(detail.getByRole('textbox')).toHaveCount(0);
    await page
      .getByTestId('native-reply-confirmation')
      .getByRole('link', { name: 'Full history of the answered work' })
      .click();
    await expect(
      page.getByText('Use Firestore.', { exact: true }),
    ).toBeVisible();
  });

  test('reports saved-transcript admission without promising that the runner has resumed', async ({
    page,
    request,
  }) => {
    const seeded = await request.post('/api/e2e/seed', {
      data: { action: 'seed-inbox', resume: true },
    });
    expect(seeded.ok()).toBe(true);
    await page.goto('/inbox?q=native+decision&sort=newest');
    await expect(page).not.toHaveURL(/item=/);
    await expect(page.getByTestId(`queue-row-${OTHER_KEY}`)).toBeVisible();
    await openFirstDecision(page);
    const detail = page.getByTestId('native-decision-detail');
    await detail
      .getByRole('textbox', { name: 'Reply to the agent' })
      .fill('Use GitHub.');
    await detail.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(
      page.getByTestId('native-reply-confirmation').getByRole('status'),
    ).toHaveText(/Resume will be attempted when the agent starts/);
    await expect(page.getByTestId(`queue-row-${KEY}`)).toHaveCount(0);
    await expect(page.getByTestId(`queue-row-${OTHER_KEY}`)).toBeVisible();
    // The answered decision stays selected and inspectable (#1173); the next
    // decision waits in the list rather than replacing it.
    await expect(detail).toContainText('Choose native decision storage');
    await expect(page.getByTestId('native-reply-confirmation')).toContainText(
      'Choose native decision storage',
    );
  });

  test('keeps admitted confirmation when the answered decision empties the queue', async ({
    page,
    request,
  }) => {
    expect(
      (await request.post('/api/e2e/seed', { data: { action: 'reset' } })).ok(),
    ).toBe(true);
    expect(
      (
        await request.post('/api/e2e/seed', {
          data: { action: 'seed-inbox-only' },
        })
      ).ok(),
    ).toBe(true);
    await page.goto('/inbox');
    await expect(page).not.toHaveURL(/item=/);
    await openFirstDecision(page);
    await page
      .getByRole('textbox', { name: 'Reply to the agent' })
      .fill('Use Firestore.');
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(page.getByTestId(`queue-row-${KEY}`)).toHaveCount(0);
    // The selected decision stays inspectable after it leaves the queue.
    await expect(page.getByTestId('native-decision-detail')).toContainText(
      'Choose native decision storage',
    );
    await expect(page.getByTestId('native-reply-confirmation')).toContainText(
      'Reply admitted for a fresh session',
    );
    await expect(page.getByTestId('native-reply-confirmation')).toContainText(
      'Choose native decision storage',
    );
  });

  test('keeps a refused reply editable when another operator admitted a run', async ({
    baseURL,
    page,
    request,
  }) => {
    await page.goto('/inbox?q=native+decision&sort=newest');
    await expect(page).not.toHaveURL(/item=/);
    await openFirstDecision(page);
    const detail = page.getByTestId('native-decision-detail');
    const draft = detail.getByRole('textbox', { name: 'Reply to the agent' });
    await draft.fill('Keep this refused draft.');
    const admitted = await request.post(`/api/work/v1/items/${ID}/reply`, {
      headers: workAdminHeaders(baseURL),
      data: { text: 'Other operator reply' },
    });
    expect(admitted.ok()).toBe(true);
    await detail.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(
      detail.getByRole('status', { name: 'Reply status' }),
    ).toContainText('already has a run or a pull request in progress');
    await expect(draft).toHaveValue('Keep this refused draft.');
    await draft.fill('Revised refused draft.');
    await expect(draft).toHaveValue('Revised refused draft.');
    await expect(page.getByTestId('native-reply-confirmation')).toHaveCount(0);
  });

  test('withholds Reply from an admin without a Work operator grant and rejects direct admission', async ({
    page,
    request,
  }) => {
    await page.route('**/*', async (route) => {
      await route.continue({
        headers: {
          ...route.request().headers(),
          'X-e2e-auth-user': 'ungranted-admin',
        },
      });
    });
    await page.goto(SELECTED);
    const detail = page.getByTestId('native-decision-detail');
    await expect(detail).toContainText(
      'Should native decisions use Firestore or GitHub?',
    );
    await expect(detail).toContainText('Reply requires a Work operator grant');
    await expect(
      detail.getByRole('button', { name: 'Reply', exact: true }),
    ).toHaveCount(0);
    const status = await page.evaluate(async (id) => {
      const response = await fetch(`/api/work/v1/items/${id}/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-e2e-auth-user': 'ungranted-admin',
        },
        body: JSON.stringify({ text: 'Try to bypass the grant' }),
      });
      return response.status;
    }, ID);
    expect(status).toBe(401);
    const unchanged = await request.get(`/api/work/v1/items/${ID}`, {
      headers: { 'X-e2e-auth-user': 'e2e-agent-lcars-admin' },
    });
    expect(unchanged.ok()).toBe(true);
    const work = await unchanged.json();
    expect(work.state).toBe('parked');
    expect(work.runs).toHaveLength(1);
    expect(JSON.stringify(work)).not.toContain('Try to bypass the grant');
  });

  for (const width of [320, 390]) {
    test(`keeps native and GitHub list/detail usable at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/inbox');
      await page.getByTestId(`queue-row-${KEY}`).getByRole('link').click();
      const detail = page.getByTestId('native-decision-detail');
      await expect(
        detail.getByRole('textbox', { name: 'Reply to the agent' }),
      ).toBeVisible();
      await expect(
        page.getByRole('link', { name: 'Back to Inbox list' }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.getByRole('link', { name: 'Back to Inbox list' }).click();
      await expect(page.getByTestId(`queue-row-${KEY}`)).toBeVisible();
      await page
        .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
        .getByRole('link')
        .click();
      await expect(
        page.getByRole('textbox', { name: 'GitHub comment', exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    });
  }
});
