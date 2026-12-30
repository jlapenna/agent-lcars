import fs from 'node:fs';
import path from 'node:path';

import { expect, type Locator, test } from '@playwright/test';
import { parse } from 'yaml';

import { resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  NATIVE_WORK_ID,
  readNativeRuns,
  seedNativeOutput,
} from './util/native-work';

useE2eAdminBeforeEach();

function catalog() {
  const directory = path.join(
    process.cwd(),
    '.lcars/jobs/frontend-performance-quality',
  );
  const definition = {
    repository: 'jlapenna/agent-lcars',
    name: 'frontend-performance-quality',
    revision: 'a'.repeat(40),
    digest: 'b'.repeat(64),
    job: parse(fs.readFileSync(path.join(directory, 'job.yaml'), 'utf8')),
    recipeText: fs.readFileSync(path.join(directory, 'recipe.yaml'), 'utf8'),
    parameters: [
      {
        key: 'target',
        description: 'Frontend to inspect',
        requirement: 'required',
        input_type: 'string',
      },
    ],
  };
  return [
    {
      id: '1'.repeat(64),
      repository: definition.repository,
      name: definition.name,
      enabled: false,
      refreshedAt: '2026-10-31T14:00:00Z',
      definition,
    },
    {
      id: '2'.repeat(64),
      repository: 'supersprinklesracing/sprinkles',
      name: definition.name,
      enabled: true,
      refreshedAt: '2026-10-31T14:00:00Z',
      definition: {
        ...definition,
        repository: 'supersprinklesracing/sprinkles',
      },
    },
    {
      id: '3'.repeat(64),
      repository: 'jlapenna/jclaw',
      name: 'weekly-security-audit',
      enabled: false,
      refreshedAt: '2026-10-31T14:00:00Z',
      error: 'Source refresh failed',
    },
  ];
}

test('browse all registrations and review the exact definition before enabling and running', async ({
  page,
}) => {
  const jobs = catalog();
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let failRun = true;
  await page.route('**/api/work/v1/jobs**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET')
      return route.fulfill({
        json: request.url().endsWith('/profiles')
          ? [jobs[0].definition!.job.execution.profile, 'dev-personal']
          : jobs,
      });
    const pathname = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    calls.push({ path: pathname, body });
    if (pathname.endsWith('/enable')) {
      jobs[0].enabled = body.enabled;
      return route.fulfill({ json: jobs[0] });
    }
    if (failRun) {
      failRun = false;
      return route.fulfill({
        status: 503,
        json: { error: 'Admission temporarily unavailable' },
      });
    }
    return route.fulfill({
      json: {
        id: '4'.repeat(64),
        profile: {
          name: body.profile ?? jobs[0].definition!.job.execution.profile,
          credentials:
            body.profile === 'dev-personal'
              ? { github: 'jlapenna' }
              : undefined,
        },
        jobId: jobs[0].id,
        workId: '01JOBSREQUEST',
        createdAt: '2026-10-31T15:00:00Z',
        trigger: 'manual',
        skipped: false,
      },
    });
  });
  await page.goto('/work/jobs');
  await expect(page.getByText('3 registered', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Weekly security audit/ }),
  ).toBeVisible();
  await page.getByRole('button', { name: /Weekly security audit/ }).click();
  await expect(
    page.getByText('Source refresh failed', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', {
      name: /Frontend performance quality.*jlapenna\/agent-lcars/,
    })
    .click();
  await page.getByRole('button', { name: 'Review to enable' }).click();
  const enable = page.getByRole('button', {
    name: 'Enable reviewed definition',
  });
  await expect(enable).toBeDisabled();
  await page
    .getByRole('checkbox', { name: 'I reviewed this definition and recipe' })
    .check();
  // Refresh installs a different digest; prior review must no longer authorize it.
  jobs[0].definition!.digest = 'c'.repeat(64);
  await page.getByRole('button', { name: 'Refresh list', exact: true }).click();
  await page.getByRole('button', { name: 'Review to enable' }).click();
  await expect(enable).toBeDisabled();
  await page
    .getByRole('checkbox', { name: 'I reviewed this definition and recipe' })
    .check();
  await enable.click();
  await expect(page.getByText('Reviewed definition enabled.')).toBeVisible();
  expect(calls[0].body).toEqual({ digest: 'c'.repeat(64), enabled: true });
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  expect(calls).toHaveLength(1); // Required parameters are not sent empty.
  await page.getByRole('textbox', { name: 'target' }).fill('console');
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Jobs could not be updated' }),
  ).toContainText('Admission temporarily unavailable');
  await expect(page.getByRole('textbox', { name: 'target' })).toHaveValue(
    'console',
  );
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(
    page.getByRole('link', { name: 'Open Work for status and cancellation' }),
  ).toHaveAttribute('href', '/work/01JOBSREQUEST');
  expect(calls.at(-1)?.body).toMatchObject({
    digest: 'c'.repeat(64),
    parameters: { target: 'console' },
  });
  // A newly installed recipe must not inherit parameters absent from its schema.
  jobs[0].enabled = false;
  jobs[0].definition!.digest = 'd'.repeat(64);
  jobs[0].definition!.parameters[0].key = 'frontend';
  await page.getByRole('button', { name: 'Refresh list', exact: true }).click();
  await page.getByRole('button', { name: 'Review to enable' }).click();
  await page
    .getByRole('checkbox', { name: 'I reviewed this definition and recipe' })
    .check();
  await enable.click();
  await expect(page.getByText('Reviewed definition enabled.')).toBeVisible();
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  await page.getByRole('textbox', { name: 'frontend' }).fill('console');
  await page
    .getByRole('combobox', { name: 'Execution profile', exact: true })
    .selectOption('dev-personal');
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect(
    page.getByRole('link', { name: 'Open Work for status and cancellation' }),
  ).toBeVisible();
  expect(calls.at(-1)?.body).toMatchObject({
    parameters: { frontend: 'console' },
    profile: 'dev-personal',
  });
  expect(calls.at(-1)?.body.parameters).not.toHaveProperty('target');
});

for (const width of [390, 1280]) {
  test(`source recovery brings the repository form into focus at ${width}px`, async ({
    page,
  }) => {
    const jobs = catalog();
    jobs[1].error = 'Source refresh failed';
    await page.route('**/api/work/v1/jobs', (route) =>
      route.fulfill({ json: jobs }),
    );
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/work/jobs');
    const sourceHeading = page.getByRole('heading', {
      name: 'Repository sources',
      exact: true,
    });
    const repository = page.getByRole('combobox', {
      name: 'Repository',
      exact: true,
    });
    await page
      .getByRole('button', { name: 'Repository sources', exact: true })
      .press('Enter');
    await expect(sourceHeading).toBeFocused();
    await expect(sourceHeading).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    await expect(repository).toBeFocused();

    // Recovery must refocus the form even when it is already open above the job.
    await page
      .getByRole('button', {
        name: /Frontend performance quality.*supersprinklesracing\/sprinkles/,
      })
      .click();
    await page
      .getByRole('button', { name: 'Review repository source' })
      .press('Enter');
    await expect(sourceHeading).toBeFocused();
    await expect(sourceHeading).toBeInViewport({ ratio: 1 });
    await expect(repository).toHaveValue('supersprinklesracing/sprinkles');
    await page.keyboard.press('Tab');
    await expect(repository).toBeFocused();

    await page
      .getByRole('button', { name: 'Close sources', exact: true })
      .click();
    jobs.length = 0;
    await page
      .getByRole('button', { name: 'Refresh list', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Refresh repository jobs', exact: true })
      .press('Enter');
    await expect(sourceHeading).toBeFocused();
    await expect(sourceHeading).toBeInViewport({ ratio: 1 });
  });

  test(`review opens the installed definition even after a source error at ${width}px`, async ({
    page,
  }) => {
    const jobs = catalog();
    jobs[0].error = 'Source refresh failed';
    await page.route('**/api/work/v1/jobs', (route) =>
      route.fulfill({ json: jobs }),
    );
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/work/jobs');
    await page
      .getByRole('button', {
        name: /Frontend performance quality.*jlapenna\/agent-lcars/,
      })
      .click();
    const review = page.getByRole('button', {
      name: 'Review to enable',
      exact: true,
    });
    await expect(review).toBeEnabled();
    await review.press('Enter');
    const heading = page.getByRole('heading', {
      name: 'Review definition and recipe',
      exact: true,
    });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(
      page.getByText(
        'Refresh the repository source before enabling this job.',
        { exact: true },
      ),
    ).toBeVisible();
    const confirmation = page.getByRole('checkbox', {
      name: 'I reviewed this definition and recipe',
    });
    const enable = page.getByRole('button', {
      name: 'Enable reviewed definition',
    });
    await expect(confirmation).toBeDisabled();
    await expect(enable).toBeDisabled();

    // A healthy refresh restores enablement, but still requires explicit review.
    jobs[0].error = undefined;
    await page
      .getByRole('button', { name: 'Refresh list', exact: true })
      .click();
    await page.getByRole('button', { name: 'Overview', exact: true }).click();
    await review.press('Enter');
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(enable).toBeDisabled();
    await confirmation.check();
    await expect(enable).toBeEnabled();
  });
}

test('registry and selected detail fit phone, tablet and desktop in both themes', async ({
  page,
}) => {
  const ring = async (control: Locator) => {
    await control.focus();
    return control.evaluate((element) => {
      const style = getComputedStyle(element);
      const parser = document.createElement('canvas').getContext('2d');
      if (!parser) throw new Error('Color parser unavailable');
      parser.fillStyle = style.outlineColor;
      return {
        color: parser.fillStyle,
        width: style.outlineWidth,
        offset: style.outlineOffset,
        style: style.outlineStyle,
      };
    });
  };
  await page.route('**/api/work/v1/jobs', (route) =>
    route.fulfill({ json: catalog() }),
  );
  for (const scheme of ['dark', 'light'] as const) {
    await page.addInitScript(
      (value) => localStorage.setItem('mantine-color-scheme-value', value),
      scheme,
    );
    for (const width of [320, 390, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/work/jobs');
      await expect(
        page.getByText('3 registered', { exact: true }),
      ).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute(
        'data-mantine-color-scheme',
        scheme,
      );
      await expect(
        page.getByRole('button', { name: /Weekly security audit/ }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      const sources = page.getByRole('button', {
        name: 'Repository sources',
        exact: true,
      });
      expect(
        await sources.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBe(true);
      await page.keyboard.press('Tab');
      const sharedRing = await page.locator('html').evaluate((element) => {
        const style = getComputedStyle(element);
        const parser = document.createElement('canvas').getContext('2d');
        if (!parser) throw new Error('Color parser unavailable');
        parser.fillStyle = style.getPropertyValue('--lcars-focus').trim();
        return {
          color: parser.fillStyle,
          width: style.getPropertyValue('--lcars-focus-width').trim(),
          offset: style.getPropertyValue('--lcars-focus-offset').trim(),
          style: 'solid',
        };
      });
      await expect
        .poll(() =>
          ring(
            page
              .getByRole('banner')
              .getByRole('button', { name: 'Refresh', exact: true }),
          ),
        )
        .toEqual(sharedRing);
      const row = page.getByRole('button', {
        name: /Frontend performance quality.*jlapenna\/agent-lcars/,
      });
      await expect.poll(() => ring(row)).toEqual(sharedRing);
      await page
        .getByRole('button', {
          name: /Frontend performance quality.*jlapenna\/agent-lcars/,
        })
        .click();
      await expect(
        page.getByRole('heading', {
          name: 'Frontend performance quality',
          exact: true,
        }),
      ).toBeVisible();
      await page
        .getByRole('button', { name: 'Definition & recipe', exact: true })
        .click();
      await page.keyboard.press('Tab');
      await expect
        .poll(() =>
          ring(
            page.getByRole('button', {
              name: 'Definition & recipe',
              exact: true,
            }),
          ),
        )
        .toEqual(sharedRing);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      if (width < 768) {
        await page
          .getByRole('button', { name: 'All jobs', exact: true })
          .click();
        await expect(
          page.getByRole('heading', { name: 'Registered jobs' }),
        ).toBeFocused();
      }
    }
  }
});

test('retired Jobs addresses land on Work › Jobs with their query', async ({
  page,
}) => {
  await page.route('**/api/work/v1/jobs**', (route) =>
    route.fulfill({ json: [] }),
  );
  await page.goto('/jobs?repo=jlapenna%2Fagent-lcars');
  await expect(page).toHaveURL('/work/jobs?repo=jlapenna%2Fagent-lcars');
  // Jobs is a Work sub-page: the rail highlights Work, the sub-navigation Jobs.
  await expect(
    page
      .getByRole('navigation', { name: 'Console sections' })
      .getByRole('link', { name: 'Work', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    page
      .getByRole('navigation', { name: 'Work pages' })
      .getByRole('link', { name: 'Jobs', exact: true }),
  ).toHaveAttribute('aria-current', 'page');

  await page.goto('/jobs/credentials');
  await expect(page).toHaveURL('/work/jobs/credentials');
  await expect(
    page.getByRole('heading', { name: 'Job credentials', exact: true }),
  ).toBeVisible();
});

test('latest job run follows the Work timeline from decision to report on a phone', async ({
  page,
  request,
}) => {
  await resetCliSessions();
  try {
    const seeded = await request.post('/api/e2e/seed', {
      data: { action: 'seed-inbox-only' },
    });
    expect(seeded.ok()).toBe(true);
    const [workRun] = await readNativeRuns();
    const job = { ...catalog()[0], latest: '4'.repeat(64) };
    await page.route('**/api/work/v1/jobs', (route) =>
      route.fulfill({ json: [job] }),
    );
    await page.route('**/api/work/v1/jobs/occurrences/*', (route) =>
      route.fulfill({
        json: {
          id: job.latest,
          jobId: job.id,
          createdAt: workRun.createdAt,
          workId: NATIVE_WORK_ID,
          trigger: 'schedule',
          profile: { name: 'repository' },
          skipped: false,
        },
      }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/work/jobs');
    await page
      .getByRole('button', { name: /Frontend performance quality/ })
      .click();
    await page.getByRole('button', { name: 'Latest run' }).click();
    const timeline = page.getByRole('region', { name: 'Timeline' });
    await expect(
      timeline.getByText('The schedule triggered this run'),
    ).toBeVisible();
    await expect(timeline.getByText('Waiting for a decision')).toBeVisible();
    await seedNativeOutput('report', '# Audit findings\n\nAll checks passed.');
    await page.getByRole('button', { name: 'Refresh run' }).click();
    const report = timeline.getByRole('link', { name: 'Read full report' });
    await expect(report).toBeVisible();
    await timeline.getByText(/Event log/).click();
    await expect(
      timeline.getByRole('link', { name: 'Run 1' }).first(),
    ).toHaveAttribute(
      'href',
      `/work/${NATIVE_WORK_ID}#run-work%3A${NATIVE_WORK_ID}%2Fr1`,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await report.click();
    await expect(
      page.getByRole('heading', { name: 'Audit findings' }),
    ).toBeInViewport();
  } finally {
    await resetCliSessions();
  }
});
