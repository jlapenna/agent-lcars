import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

import { E2E_ITEM_NUMBERS, resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  NATIVE_WORK_ID,
  readNativeRuns,
  seedDetailNavigationEvidence,
  seedNativeOutput,
} from './util/native-work';
import { readTaskAdmission } from './util/orchestrator-seed';

useE2eAdminBeforeEach();

test.beforeEach(async ({ request }) => {
  await resetCliSessions();
  const seeded = await request.post('/api/e2e/seed', {
    data: { action: 'seed-inbox', resume: true },
  });
  expect(seeded.ok()).toBe(true);
});

test.afterAll(async () => {
  await resetCliSessions();
});

const journeys = [
  {
    name: 'native',
    title: 'Reply',
    field: 'Reply to the agent',
    submit: 'Send reply',
    notices: 0,
    path: `/work/${NATIVE_WORK_ID}`,
    issue: undefined,
    open: async (page: Page) => {
      await page.goto('/work?view=items');
      const follow = page.getByRole('navigation', { name: 'Continue work' });
      await follow.getByRole('link', { name: 'Parked' }).click();
      await expect(page).toHaveURL('/work?state=parked');
      const cards = page.getByTestId('work-cards');
      await expect(cards).toHaveCount(1);
      await expect(
        cards.getByText('Should native decisions use Firestore or GitHub?'),
      ).toBeVisible();
      await cards
        .getByRole('link', {
          name: 'Choose native decision storage',
          exact: true,
        })
        .click();
    },
    question: 'Should native decisions use Firestore or GitHub?',
    verifyReply: async (page: Page) => {
      await expect(page.getByTestId('work-reply-confirmation')).toContainText(
        'Resume will be attempted when the agent starts.',
      );
      const runs = await readNativeRuns();
      const reply = runs.find((run) => run.runId.endsWith('/r2'));
      return {
        run: reply,
        expected: { params: { resumeSessionId: 'e2e-native-resume-session' } },
      };
    },
  },
  {
    name: 'GitHub',
    title: 'Reply on GitHub',
    field: 'GitHub comment',
    submit: 'Post and hand off to claude',
    notices: 1,
    path: `/task/supersprinklesracing/sprinkles/${E2E_ITEM_NUMBERS.humanNeeded}`,
    issue: E2E_ITEM_NUMBERS.humanNeeded,
    open: (page: Page, path: string) => page.goto(path),
    question: 'Which retention window?',
    verifyReply: async (page: Page) => {
      await expect(
        page.getByRole('status').filter({ hasText: 'Dispatched claude' }),
      ).toBeVisible();
      const admission = await readTaskAdmission(E2E_ITEM_NUMBERS.humanNeeded);
      await expect(
        page.getByRole('button', { name: 'Retry', exact: true }),
      ).toHaveCount(0);
      return {
        run: admission.run,
        expected: {
          state: 'running',
          params: {
            mode: 'reply',
            reply: 'Use thirty days and retain the audit trail.',
            replyChannel: 'console',
            replyPrincipal: 'github:e2e-agent-lcars-admin',
          },
        },
      };
    },
  },
];
for (const journey of journeys) {
  test(`${journey.name} task detail shares parked conversation and navigation on a phone`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const detailPath = journey.path;
    const { ref, sessionId } = await seedDetailNavigationEvidence(
      journey.issue,
    );
    await journey.open(page, detailPath);
    await expect(page).toHaveURL(detailPath);
    const history = page.getByTestId('task-detail-history');
    await expect(history).toBeVisible();
    await expect(
      history
        .getByRole('region', { name: 'Human work summary' })
        .getByRole('listitem'),
    ).toHaveCount(2);
    // Both addresses use one item page under Work.
    await expect(
      page
        .locator(
          '.console-header[data-current="work"]:not([data-streaming-fallback])',
        )
        .first(),
    ).toBeVisible();
    await expect(page.getByTestId('item-summary-state')).toContainText(
      'parked',
    );
    await expect(history.getByTestId('agent-turn')).toContainText(
      journey.question,
    );
    const timeline = page.getByRole('region', { name: 'Timeline' });
    await expect(timeline.getByText('Waiting for a decision')).toBeVisible();
    await expect(
      timeline.getByText('Session started', { exact: true }).first(),
    ).toBeHidden();
    await timeline.getByText(/Event log/).click();
    await expect(
      timeline.getByRole('link', { name: 'Run 1', exact: true }).first(),
    ).toBeVisible();
    await expect(
      timeline.getByText('Session started', { exact: true }).first(),
    ).toBeVisible();
    for (const heading of [
      'Conversation',
      'Runs',
      'Session history',
      'Deliverables',
    ]) {
      await expect(
        history.getByRole('heading', { name: heading, exact: true }),
      ).toBeVisible();
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expect(
      history.getByTestId('task-deliverables').getByRole('link'),
    ).toHaveAttribute('href', ref);
    const panel = history.getByRole('region', { name: 'Session history' });
    await expect(panel.getByRole('link', { name: 'Run 1' })).toBeVisible();
    const transcript = panel.getByRole('link', { name: 'Transcript' });
    await expect(transcript).toHaveAttribute(
      'href',
      `/sessions/${sessionId}#transcript`,
    );
    const session = history.getByRole('link', {
      name: 'Task detail audit session',
      exact: true,
    });
    await expect(session).toHaveAttribute('href', `/sessions/${sessionId}`);
    await session.click();
    await expect(page).toHaveURL(`/sessions/${sessionId}`);
    await expect(
      page.getByRole('heading', {
        name: 'Task detail audit session',
        exact: true,
      }),
    ).toBeVisible();
    await page.goto(detailPath);
    await page
      .getByRole('button', { name: journey.title, exact: true })
      .click();
    const dialog = page.getByRole('dialog', {
      name: journey.title,
      exact: true,
    });
    await expect(dialog).toContainText(journey.question);
    await expect(
      dialog.getByText(
        `supersprinklesracing/sprinkles#${E2E_ITEM_NUMBERS.humanNeeded} under your GitHub username. Anyone who can read the issue can see it.`,
      ),
    ).toHaveCount(journey.notices);
    await dialog
      .getByRole('textbox', { name: journey.field, exact: true })
      .fill('Use thirty days and retain the audit trail.');
    await dialog
      .getByRole('button', { name: journey.submit, exact: true })
      .click();
    const { run, expected } = await journey.verifyReply(page);
    expect(run).toMatchObject(expected);
    const replyId = String(run?.runId);
    await page.reload();
    await expect(
      timeline.getByText(/The agent waited for a decision/),
    ).toBeVisible();
    await expect(timeline.getByText('A reply resumed the work')).toBeVisible();
    const latestRun = panel.getByRole('link', { name: /^Run / });
    await expect(latestRun).toHaveAttribute(
      'href',
      '#run-' + encodeURIComponent(replyId),
    );
    await latestRun.click();
    await expect(page.getByTestId('item-run-row-' + replyId)).toBeInViewport();
    await expect(session).toBeHidden();
    await panel.locator('summary').first().click();
    await expect(session).toBeVisible();
    await transcript.click();
    await expect(page.locator('#transcript')).toBeInViewport();
    await page.goto(detailPath);
    await expect(timeline.getByText('Waiting for a decision')).toHaveCount(0);
    await expect(timeline).toContainText(
      '“Use thirty days and retain the audit trail.”',
    );
    await expect(
      page
        .getByTestId('task-detail-history')
        .getByText('Use thirty days and retain the audit trail.', {
          exact: true,
        }),
    ).toBeVisible();
    await expect(page.getByTestId('item-summary-state')).toContainText(
      'running',
    );
  });
}

test('timeline opens the generated summary after a follow-up folds it away', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ending = 'The nightly backup finished at 03:12.';
  await seedNativeOutput(
    'inbox-summary',
    'The backup volume is at 41%. ' +
      'Capacity is stable. '.repeat(12) +
      ending,
  );
  await page.goto(`/work/${NATIVE_WORK_ID}`);
  const timeline = page.getByRole('region', { name: 'Timeline' });
  const link = timeline.getByRole('link', { name: 'Read full summary' });
  await expect(link).toBeVisible();
  await expect(timeline).not.toContainText(ending);
  await page.getByRole('button', { name: 'Follow up', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Follow up' });
  await dialog
    .getByRole('textbox', { name: 'What should happen next?' })
    .fill('Check snapshots too.');
  await expect(
    dialog.getByRole('radio', { name: 'Continue this task', exact: true }),
  ).toBeChecked();
  await dialog.getByRole('button', { name: 'Continue task' }).click();
  await expect(page.getByTestId('work-reply-confirmation')).toBeVisible();
  await page.reload();
  const output = page.getByTestId('agent-turn').filter({ hasText: ending });
  await expect(output).toBeHidden();
  await link.click();
  await expect(output).toBeInViewport();
  await expect(output).toBeVisible();
});

test('one Work follow-up dialog creates a linked task while retaining the original', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedNativeOutput('report', 'The backup retention report is ready.');
  const originalRuns = await readNativeRuns();
  await page.goto('/work?focus=' + NATIVE_WORK_ID);
  const followUp = page.getByRole('button', { name: 'Follow up', exact: true });
  await expect(followUp).toHaveCount(1);
  await followUp.click();
  const dialog = page.getByRole('dialog', { name: 'Follow up', exact: true });
  await expect(
    dialog.getByText('The backup retention report is ready.'),
  ).toBeVisible();
  const instruction = dialog.getByRole('textbox', {
    name: 'What should happen next?',
  });
  await instruction.fill('Add a snapshot retention report.');
  await dialog
    .getByRole('radio', { name: 'Create a separate task', exact: true })
    .check();
  await expect(instruction).toHaveValue('Add a snapshot retention report.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await followUp.click();
  await expect(instruction).toHaveValue('Add a snapshot retention report.');
  await dialog
    .getByRole('button', { name: 'Create task', exact: true })
    .click();
  await expect(page).toHaveURL(/\/work\?focus=[A-Z0-9]+&repo=/);
  expect(new URL(page.url()).searchParams.get('focus')).not.toBe(
    NATIVE_WORK_ID,
  );
  await expect(
    page.getByRole('heading', {
      name: 'Add a snapshot retention report.',
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'original task', exact: true }),
  ).toHaveAttribute(
    'href',
    new URL('/work/' + NATIVE_WORK_ID, page.url()).href,
  );
  expect((await readNativeRuns()).map((run) => run.runId)).toEqual(
    originalRuns.map((run) => run.runId),
  );
});

test('output report links lead to the formatted findings on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedNativeOutput(
    'report',
    '# Backup capacity\n\n| Volume | Used |\n| --- | --- |\n| Snapshots | 41% |\n\nRetention is on schedule.',
  );
  await page.goto(`/work/${NATIVE_WORK_ID}`);
  const turn = page.getByTestId('agent-turn');
  const heading = turn.getByRole('heading', { name: 'Backup capacity' });
  await expect(turn.getByRole('cell', { name: '41%' })).toBeVisible();
  for (const section of [
    page.getByRole('region', { name: 'Timeline' }),
    page.getByTestId('task-deliverables'),
  ]) {
    await section.getByRole('link', { name: 'Read full report' }).click();
    await expect(heading).toBeInViewport();
  }
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
});
