import type {
  APIRequestContext,
  Locator,
  Page,
  Request,
  Route,
} from '@playwright/test';
import { expect, test } from '@playwright/test';

import { E2E_ITEM_NUMBERS, usePopulatedFixtures } from './seed';
import {
  E2E_ADMIN_HEADERS,
  setE2eAdminUser,
  useE2eAdminBeforeEach,
} from './util/e2e-test-utils';
import { seedQuestion } from './util/native-work';
import {
  readTaskAdmission,
  seedGithubPark,
  seedTaskDeliverableHistory,
  updateDashboardAnchor,
} from './util/orchestrator-seed';

// Trace mode is a worker option: Playwright rejects it inside a nested
// describe. Retain first-attempt failure evidence for this Inbox journey file.
test.use({ trace: 'retain-on-failure' });

const REPOSITORY = 'supersprinklesracing/sprinkles';
const REPO_QUERY = encodeURIComponent(REPOSITORY);
const GITHUB = '/api/e2e/github';
const pathFor = (suffix: string) => `repos/${REPOSITORY}/${suffix}`;
// Console replies carry a hidden marker so the issue_comment webhook does not
// dispatch them again (apps/console/src/lib/console-reply-marker.ts).
const consoleReply = (text: string) =>
  `${text}\n\n<!-- agent-lcars:console-reply -->`;
interface Mutation {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  rejected: boolean;
}

useE2eAdminBeforeEach();
usePopulatedFixtures();

async function journal(request: APIRequestContext): Promise<Mutation[]> {
  const response = await request.get(`${GITHUB}/_fixture`);
  expect(response.ok()).toBe(true);
  // Anchor-refresh GraphQL reads use POST; they are reads, not effects.
  return (await response.json()).filter(
    (entry: Mutation) =>
      entry.path !== 'graphql' ||
      String(entry.body?.['query']).includes('mutation'),
  );
}

function claimEffects(number: number): Mutation[] {
  return [
    {
      method: 'POST',
      path: pathFor(`issues/${number}/reactions`),
      body: { content: 'eyes' },
      rejected: false,
    },
    {
      method: 'POST',
      path: pathFor(`issues/${number}/assignees`),
      body: { assignees: ['agent-lcars-bot'] },
      rejected: false,
    },
  ];
}

async function configure(
  request: APIRequestContext,
  data: {
    reject?: { method: string; path: string; message: string };
    pr?: {
      number: number;
      mergeableState: string;
      requestedReviewers: string[];
    };
  },
) {
  const response = await request.post(`${GITHUB}/_fixture`, { data });
  expect(response.ok()).toBe(true);
}

async function selectItem(page: Page, number: number) {
  await page.goto(`/inbox?repo=${REPO_QUERY}&sort=newest`);
  // Wait for the Inbox band to hydrate (its rows and controls act through
  // React) before Playwright computes the click point.
  await expect(page.locator('.decision-toolbar')).toHaveAttribute(
    'data-hydrated',
    '',
  );
  await page.getByTestId(`queue-row-${number}`).getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`item=[^&]*${number}`));
  return page.url();
}

async function expectResolvedMergeRefusal(
  page: Page,
  click: () => Promise<void>,
  message: string,
  number: number,
  head: string,
  controlledDelayMs: number,
) {
  // The production notifications limiter serializes approval and merge at
  // 3s intervals; a preceding notification measured a 6s action even with
  // 12ms provider calls (#2228). Keep the existing merge action allowance,
  // then give rendered refusal its separate, unchanged 5s bound. Neither
  // an unfinished action nor missing/incorrect feedback is accepted.
  const actionTimeout = 20_000;
  const renderTimeout = 5_000;
  // Match the action's public arguments, not Next's opaque action ID. The
  // live dashboard submits a separate refresh action to this same URL.
  const isMergeAction = (request: Request) => {
    if (
      request.method() !== 'POST' ||
      new URL(request.url()).pathname !== '/inbox' ||
      !request.headers()['next-action']
    )
      return false;
    try {
      const args: unknown = request.postDataJSON();
      if (!Array.isArray(args) || args.length !== 3) return false;
      const repo = args[0] as { owner?: string; name?: string } | null;
      return (
        repo?.owner === 'supersprinklesracing' &&
        repo?.name === 'sprinkles' &&
        args[1] === number &&
        args[2] === head
      );
    } catch {
      return false;
    }
  };
  let intendedRequest: Request | undefined;
  let delayApplied = false;
  const onRequest = (request: Request) => {
    if (!intendedRequest && isMergeAction(request)) intendedRequest = request;
  };
  const delayResponse = async (route: Route) => {
    // Preserve the earlier fixture-auth route for refreshes and other work.
    if (delayApplied || route.request() !== intendedRequest)
      return route.fallback();
    delayApplied = true;
    // fetch bypasses the earlier admin interceptor: reuse its exact fixture
    // identity and reject redirects rather than holding a login response.
    const response = await route.fetch({
      headers: {
        ...(await route.request().allHeaders()),
        ...E2E_ADMIN_HEADERS,
      },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('text/x-component');
    await expect(
      page
        .getByTestId('decision-detail')
        .getByRole('button', { name: 'Approve & Merge', exact: true }),
    ).toBeDisabled({ timeout: renderTimeout });
    await new Promise((resolve) => setTimeout(resolve, controlledDelayMs));
    await route.fulfill({ response });
  };
  page.on('request', onRequest);
  try {
    if (controlledDelayMs) {
      // Bounded fault injection for the observed >5s readiness boundary,
      // not a sleep used to make an assertion pass. Fetch once so the real
      // app and effect journal still execute exactly one authorized action.
      await page.route('**/inbox?**', delayResponse);
    }
    // ServerAction streams can end with requestfailed/ERR_ABORTED after the
    // response has already resolved the UI. Require the intended response,
    // then the pending/refusal assertions below, rather than transport EOF.
    const completed = page.waitForResponse(
      (response) => response.request() === intendedRequest,
      { timeout: actionTimeout },
    );
    const [response] = await Promise.all([completed, click()]);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('text/x-component');
    if (controlledDelayMs) expect(delayApplied).toBe(true);
    await Promise.all([
      expect(
        page
          .getByTestId('decision-detail')
          .getByRole('button', { name: 'Approve & Merge', exact: true }),
      ).toBeEnabled({ timeout: renderTimeout }),
      expect(page.getByText(message, { exact: true })).toBeVisible({
        timeout: renderTimeout,
      }),
    ]);
  } finally {
    page.off('request', onRequest);
    if (controlledDelayMs) await page.unroute('**/inbox?**', delayResponse);
  }
}

async function expectScope(page: Page, url: string) {
  await expect(page).toHaveURL(url);
  expect(new URL(page.url()).searchParams.get('repo')).toBe(REPOSITORY);
}

test('Work sends a parked agent the reviewed comment without reposting it on GitHub', async ({
  page,
  request,
}) => {
  const issue = E2E_ITEM_NUMBERS.humanNeeded;
  const ask =
    'Which [retention window](https://example.org/policy) should I use?';
  const runId = await seedGithubPark(
    issue,
    `I posted the question.\n\nHuman ask: ${ask}\n\nHuman option: Keep 30 days\nHuman option: Keep 90 days`,
  );
  const comment = 'Keep **90 days**.';
  await updateDashboardAnchor({
    issue,
    labels: ['status:needs-human'],
    lastComment: {
      author: 'e2e-agent-lcars-admin',
      body: consoleReply(comment),
      createdAt: new Date().toISOString(),
      url: `https://github.com/${REPOSITORY}/issues/${issue}#issuecomment-42`,
    },
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(`/work?focus=${REPO_QUERY}%23${issue}`);
  const question = page.getByRole('region', { name: 'Decision needed' });
  const policy = (container: Locator) =>
    container.getByRole('link', { name: 'retention window' });
  await expect(policy(question)).toHaveAttribute(
    'href',
    'https://example.org/policy',
  );
  await expect(question.getByRole('listitem')).toHaveText([
    'Keep 30 days',
    'Keep 90 days',
  ]);
  await expect(question.getByText('90 days', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Reply on GitHub' }).click();
  const github = page.getByRole('dialog', { name: 'Reply on GitHub' });
  await expect(github).toContainText(
    `${REPOSITORY}#${issue} under your GitHub username. Anyone who can read the issue can see it.`,
  );
  await expect(
    github.getByRole('button', { name: 'Post comment' }),
  ).toBeVisible();
  await expect(github).toContainText('The agent will stay paused.');
  await expect(policy(github)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Answer agent' }).click();
  await expect(
    policy(page.getByRole('dialog', { name: 'Answer agent' })),
  ).toBeVisible();
  const field = page.getByRole('textbox', {
    name: 'Instructions for the agent',
  });
  await expect(field).toHaveValue(comment);
  const reply = 'Keep 90 days and preserve the audit trail.';
  await field.fill(reply);
  await page.getByRole('button', { name: 'Send to agent' }).click();
  await expect
    .poll(() => readTaskAdmission(issue))
    .toMatchObject({
      run: {
        pipeline: 'claude',
        params: { mode: 'reply', reply, replyExpectedParkedRunId: runId },
      },
    });
  await expect(question).toHaveCount(0);
  await expect(
    page
      .getByRole('complementary', { name: 'Current status and actions' })
      .locator('summary')
      .filter({ hasText: /Reply accepted. Waiting for the agent/ }),
  ).toBeVisible();
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
  expect(
    (await journal(request)).filter(
      ({ path }) => path === pathFor(`issues/${issue}/comments`),
    ),
  ).toEqual([]);
});

test.describe('Inbox authorized action journeys', () => {
  test('Comment only posts once without Work; a selected pipeline hands off once on mobile', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const number = E2E_ITEM_NUMBERS.humanNeededPostDeploy;
    const url = await selectItem(page, number);
    const detail = page.getByTestId('decision-detail');
    await detail
      .getByRole('button', { name: 'Reply on GitHub', exact: true })
      .click();
    const draft = detail.getByRole('textbox', { name: 'GitHub comment' });
    await expect(
      detail.getByText('Comment only', { exact: true }),
    ).toBeVisible();
    await expect(detail).toContainText(
      `${REPOSITORY}#${number} under your GitHub username. Anyone who can read the issue can see it.`,
    );
    await draft.fill('Keep the human decision open.');
    await detail
      .getByRole('button', { name: 'Post comment', exact: true })
      .click();
    await expect(
      page.getByText('No agent assigned - posted as a comment only', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(draft).toHaveValue('');
    expect(await journal(request)).toEqual([
      {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        body: { body: consoleReply('Keep the human decision open.') },
        rejected: false,
      },
    ]);
    expect(await readTaskAdmission(number)).toEqual({
      task: undefined,
      run: undefined,
    });
    const commentOnlyIssue = await request.get(
      `${GITHUB}/${pathFor(`issues/${number}`)}`,
    );
    expect((await commentOnlyIssue.json()).labels).toContainEqual({
      name: 'status:needs-human',
    });
    await expectScope(page, url);

    await detail.getByText('/codex', { exact: true }).click();
    await draft.fill('Use a 30-day retention window.');
    await detail
      .getByRole('button', { name: 'Post and hand off to codex', exact: true })
      .click();
    await expect(
      page.getByText(`#${number}: Dispatched codex`, { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => readTaskAdmission(number))
      .toMatchObject({
        task: {
          work: {
            origin: { principal: 'github:e2e-agent-lcars-admin' },
            spec: { pipeline: 'codex', target: { repo: REPOSITORY } },
          },
        },
        run: {
          pipeline: 'codex',
          state: 'running',
          params: { mode: 'implement' },
        },
      });
    const mutations = await journal(request);
    expect(
      mutations
        .filter(({ path }) => path.endsWith('/comments'))
        .map(({ body }) => body),
    ).toEqual([
      { body: consoleReply('Keep the human decision open.') },
      { body: consoleReply('Use a 30-day retention window.') },
    ]);
    expect(mutations.filter(({ path }) => path.endsWith('/labels'))).toEqual([
      {
        method: 'PUT',
        path: pathFor(`issues/${number}/labels`),
        body: {
          labels: [
            'status:needs-human',
            'status:post-deploy-action',
            'agent:codex',
          ],
        },
        rejected: false,
      },
    ]);
    expect(mutations).toEqual([
      {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        body: { body: consoleReply('Keep the human decision open.') },
        rejected: false,
      },
      {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        body: { body: consoleReply('Use a 30-day retention window.') },
        rejected: false,
      },
      ...claimEffects(number),
      {
        method: 'PUT',
        path: pathFor(`issues/${number}/labels`),
        body: {
          labels: [
            'status:needs-human',
            'status:post-deploy-action',
            'agent:codex',
          ],
        },
        rejected: false,
      },
      {
        method: 'DELETE',
        path: pathFor(`issues/${number}/labels/status:needs-human`),
        body: null,
        rejected: false,
      },
    ]);
    // QueueExecutor admissions stay durable; no legacy workflow or CI-flag write.
    expect(
      mutations.some(
        ({ path }) => path.includes('/actions/') || path.includes('/variables'),
      ),
    ).toBe(false);
    const assignedIssue = await request.get(
      `${GITHUB}/${pathFor(`issues/${number}`)}`,
    );
    expect((await assignedIssue.json()).labels).toEqual([
      { name: 'status:post-deploy-action' },
      { name: 'agent:codex' },
    ]);
    await expectScope(page, url);
    await expect(detail).toBeVisible();
    await expect(page.getByTestId('decision-list')).toBeHidden();
    await page
      .getByRole('link', { name: 'Back to Inbox list', exact: true })
      .click();
    expect(new URL(page.url()).searchParams.get('repo')).toBe(REPOSITORY);
    expect(new URL(page.url()).searchParams.get('sort')).toBe('newest');
    await expect(page.getByTestId('decision-list')).toBeVisible();
  });

  test('an assigned reply preserves its Work pipeline and carries the exact reply into a fresh run', async ({
    page,
    request,
  }) => {
    const number = E2E_ITEM_NUMBERS.humanNeeded;
    const url = await selectItem(page, number);
    const detail = page.getByTestId('decision-detail');
    await detail
      .getByRole('button', { name: 'Reply on GitHub', exact: true })
      .click();
    await detail
      .getByRole('textbox', { name: 'GitHub comment' })
      .fill('Choose 90 days.');
    await detail
      .getByRole('button', { name: 'Post and hand off to claude', exact: true })
      .click();
    await expect(
      page.getByText(`#${number}: Dispatched claude`, { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => readTaskAdmission(number))
      .toMatchObject({
        task: { work: { spec: { pipeline: 'claude' } } },
        run: {
          pipeline: 'claude',
          state: 'running',
          params: { mode: 'reply', reply: 'Choose 90 days.' },
        },
      });
    expect(await journal(request)).toEqual([
      {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        body: { body: consoleReply('Choose 90 days.') },
        rejected: false,
      },
      ...claimEffects(number),
      {
        method: 'DELETE',
        path: pathFor(`issues/${number}/labels/status:needs-human`),
        body: null,
        rejected: false,
      },
    ]);
    await expectScope(page, url);
  });

  test('a verified GitHub park dispatches the exact answer in one click', async ({
    page,
    request,
  }) => {
    const number = E2E_ITEM_NUMBERS.humanNeeded;
    const ask = 'Choose the archive retention window.';
    const reply = `Selected: Keep 90 days\n\nFor this request: ${ask}`;
    const parkedRunId = await seedGithubPark(
      number,
      `Human ask: ${ask}\nHuman option: Keep 30 days\nHuman option: Keep 90 days`,
    );
    await updateDashboardAnchor({
      issue: number,
      labels: ['status:needs-human', 'agent:claude', 'agent-option:cross-repo'],
    });
    await selectItem(page, number);
    const detail = page.getByTestId('decision-detail');
    await expect(detail.getByLabel('Human ask')).toHaveText(ask);
    await expect(
      detail.getByRole('button', { name: 'Keep 30 days' }),
    ).toBeEnabled();
    await detail.getByRole('button', { name: 'Keep 90 days' }).click();
    await expect(page.getByText(/Reply admitted/)).toBeVisible();
    await expect
      .poll(() => readTaskAdmission(number))
      .toMatchObject({
        run: {
          pipeline: 'claude',
          params: {
            mode: 'reply',
            reply,
            replyExpectedParkedRunId: parkedRunId,
            crossRepo: 'true',
          },
        },
      });
    expect(
      (await journal(request)).filter(
        ({ path }) => path === pathFor(`issues/${number}/comments`),
      ),
    ).toEqual([]);
  });

  test('a rejected comment keeps its draft and admits no Work', async ({
    page,
    request,
  }) => {
    const number = E2E_ITEM_NUMBERS.humanNeededPostDeploy;
    const message = 'GitHub rejected this comment';
    await configure(request, {
      reject: {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        message,
      },
    });
    const url = await selectItem(page, number);
    const detail = page.getByTestId('decision-detail');
    await detail
      .getByRole('button', { name: 'Reply on GitHub', exact: true })
      .click();
    const draft = detail.getByRole('textbox', { name: 'GitHub comment' });
    await draft.fill('Retain this rejected reply.');
    await detail
      .getByRole('button', { name: 'Post comment', exact: true })
      .click();
    await expect(detail.getByText(message)).toBeVisible();
    await expect(draft).toHaveValue('Retain this rejected reply.');
    expect(await readTaskAdmission(number)).toEqual({
      task: undefined,
      run: undefined,
    });
    expect(await journal(request)).toEqual([
      {
        method: 'POST',
        path: pathFor(`issues/${number}/comments`),
        body: { body: consoleReply('Retain this rejected reply.') },
        rejected: true,
      },
    ]);
    await expectScope(page, url);
  });

  // SSR paints the primary before React attaches its handler; a click in that
  // window is lost. Hold the real app chunks so the actual server-rendered
  // primary is observed pre-hydration, then release and use it normally.
  for (const action of ['merge', 'approve-rebase'] as const) {
    test(`${action} primary stays natively disabled until the app chunks load, then opens its confirmation`, async ({
      page,
      context,
      request,
    }) => {
      const number = E2E_ITEM_NUMBERS.reviewRequested;
      const label = action === 'merge' ? 'Approve & Merge' : 'Approve & Rebase';
      const title = `${action === 'merge' ? 'Merge' : 'Rebase'} #${number}?`;
      const mergeableState = action === 'merge' ? 'clean' : 'behind';
      const requestedReviewers = [
        process.env['AGENT_LCARS_ADMIN_GITHUB_LOGIN'] ?? 'dummy-id',
      ];
      await configure(request, {
        pr: { number, mergeableState, requestedReviewers },
      });
      await updateDashboardAnchor({
        issue: number,
        mergeableState,
        requestedReviewerLogins: requestedReviewers,
      });
      const url = await selectItem(page, number);

      const held: Route[] = [];
      let holding = true;
      const fresh = await context.newPage();
      try {
        await setE2eAdminUser(fresh);
        // Registered after the admin-header route, so it runs first; fallback
        // hands each request to that route to keep the signed fixture auth.
        await fresh.route('**/_next/static/**/*.js', async (route) => {
          if (holding) held.push(route);
          else await route.fallback();
        });
        await fresh.goto(url, { waitUntil: 'commit' });
        const primary = fresh
          .getByTestId('decision-detail')
          .getByRole('button', { name: label, exact: true });
        await expect(primary).toBeDisabled();
        expect(held.length).toBeGreaterThan(0);
        expect(await journal(request)).toEqual([]);

        holding = false;
        await Promise.all(held.splice(0).map((route) => route.fallback()));
        await expect(primary).toBeEnabled({ timeout: 30_000 });
        await primary.click();
        const dialog = fresh.getByRole('dialog', { name: title });
        await expect(dialog).toBeVisible();
        if (action === 'merge') await fresh.keyboard.press('Escape');
        else await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toBeHidden();
        expect(await journal(request)).toEqual([]);
      } finally {
        holding = false;
        await Promise.all(held.splice(0).map((route) => route.fallback()));
        await fresh.close();
      }
    });
  }

  for (const action of ['merge', 'approve-rebase', 'rebase'] as const) {
    const number = E2E_ITEM_NUMBERS.reviewRequested;
    const approved = action !== 'rebase';
    const mergeableState = action === 'merge' ? 'clean' : 'behind';
    const requestedReviewers = approved
      ? [process.env['AGENT_LCARS_ADMIN_GITHUB_LOGIN'] ?? 'dummy-id']
      : [];
    const terminalPath = pathFor(
      `pulls/${number}/${action === 'merge' ? 'merge' : 'update-branch'}`,
    );
    const click = async (page: Page, request: APIRequestContext) => {
      const detail = page.getByTestId('decision-detail');
      if (action === 'rebase') {
        await detail
          .getByRole('button', { name: `More actions for #${number}` })
          .click();
        await page
          .getByRole('menuitem', {
            name: 'Rebase onto base branch',
            exact: true,
          })
          .click();
        return;
      }
      const label = action === 'merge' ? 'Approve & Merge' : 'Approve & Rebase';
      await detail.getByRole('button', { name: label, exact: true }).click();
      const dialog = page.getByRole('dialog', {
        name: `${action === 'merge' ? 'Merge' : 'Rebase'} #${number}?`,
      });
      await expect(dialog).toBeVisible();
      expect(await journal(request)).toEqual([]);
      await dialog.getByRole('button', { name: label, exact: true }).click();
    };
    for (const rejected of [false, true]) {
      const refusal = `GitHub rejected ${action}`;
      const message = rejected
        ? approved
          ? `Approval recorded for the selected revision.${action === 'approve-rebase' ? ' Squash auto-merge was enabled before the update request.' : ''} ${refusal}`
          : refusal
        : action === 'merge'
          ? `#${number} merged`
          : action === 'rebase'
            ? `#${number} updated with the base branch`
            : 'Approval recorded, squash auto-merge enabled, and branch update requested.';
      const configuration = {
        pr: { number, mergeableState, requestedReviewers },
        ...(rejected
          ? { reject: { method: 'PUT', path: terminalPath, message: refusal } }
          : {}),
      };
      const expectedEffects = (head: string) => [
        ...(approved
          ? [
              {
                method: 'POST',
                path: pathFor(`pulls/${number}/reviews`),
                body: { event: 'APPROVE', commit_id: head },
                rejected: false,
              },
            ]
          : []),
        ...(action === 'approve-rebase'
          ? [
              {
                method: 'POST',
                path: 'graphql',
                body: expect.objectContaining({
                  variables: {
                    pullRequestId: `PR_e2e_${number}`,
                    head,
                  },
                }),
                rejected: false,
              },
            ]
          : []),
        {
          method: 'PUT',
          path: terminalPath,
          body:
            action === 'merge'
              ? { merge_method: 'squash', sha: head }
              : action === 'approve-rebase'
                ? { expected_head_sha: head }
                : null,
          rejected,
        },
      ];
      // Keep the observed merge allowance until measured product latency is qualified.
      // Merge now waits only for its GitHub mutation and authoritative projection.
      const noticeTimeout = action === 'merge' && !rejected ? 20_000 : 5_000;
      const expectedState = action === 'merge' && !rejected ? 'closed' : 'open';
      const expectedMergeable =
        action !== 'merge' && !rejected ? 'clean' : mergeableState;
      const observeFeedback =
        action === 'merge' && rejected
          ? (
              page: Page,
              request: APIRequestContext,
              delayMs: number,
              head: string,
            ) =>
              expectResolvedMergeRefusal(
                page,
                () => click(page, request),
                message,
                number,
                head,
                delayMs,
              )
          : async (page: Page, request: APIRequestContext) => {
              await click(page, request);
              await expect(
                page.getByText(message, { exact: true }),
              ).toBeVisible({
                timeout: noticeTimeout,
              });
            };

      const defineJourney = (controlledDelayMs = 0) =>
        test(`${action} ${rejected ? 'reports provider rejection' : 'performs only its authorized effects'}${controlledDelayMs ? ' after controlled delay' : ''}`, async ({
          page,
          request,
        }) => {
          await configure(request, configuration);
          await updateDashboardAnchor({
            issue: number,
            // A behind PR with no review request is agent remediation work;
            // a human reaches its rebase control only after an agent parks it.
            labels: action === 'rebase' ? ['status:needs-human'] : [],
            mergeableState,
            requestedReviewerLogins: requestedReviewers,
          });
          const url = await selectItem(page, number);
          const before = await request.get(
            `${GITHUB}/${pathFor(`pulls/${number}`)}`,
          );
          const head = (await before.json()).head.sha as string;
          await observeFeedback(page, request, controlledDelayMs, head);
          expect(await journal(request)).toEqual(expectedEffects(head));
          const issue = await request.get(
            `${GITHUB}/${pathFor(`issues/${number}`)}`,
          );
          expect((await issue.json()).state).toBe(expectedState);
          const pr = await request.get(
            `${GITHUB}/${pathFor(`pulls/${number}`)}`,
          );
          expect((await pr.json()).mergeable_state).toBe(expectedMergeable);
          expect((await readTaskAdmission(number)).run).toBeUndefined();
          await expectScope(page, url);
        });
      if (action === 'merge' && rejected) {
        test.describe('first-attempt refusal evidence', () => {
          defineJourney();
          defineJourney(6_000);
        });
      } else {
        defineJourney();
      }
    }
  }

  for (const rejected of [false, true]) {
    const message = rejected
      ? 'GitHub rejected Unstick audit creation'
      : 'unstick-prs runbook dispatched';
    const configuration = rejected
      ? { reject: { method: 'POST', path: pathFor('issues'), message } }
      : {};
    const expectedEffectsCount = rejected ? 1 : 4;
    const expectedClaims = rejected ? [] : claimEffects(9012);
    const admission = rejected
      ? { task: undefined, run: undefined }
      : {
          task: {
            work: {
              origin: { principal: 'github:e2e-agent-lcars-admin' },
              spec: { pipeline: 'claude', target: { repo: REPOSITORY } },
            },
          },
          run: {
            pipeline: 'claude',
            state: 'running',
            params: {
              mode: 'implement',
              runbook: 'unsticking-stuck-prs',
              context: '#9002: diagnose the failed E2E check only',
            },
          },
        };

    test(`Unstick ${rejected ? 'reports a provider rejection without admission' : 'creates an audit anchor and admits the scoped runbook'}`, async ({
      page,
      request,
    }) => {
      await configure(request, configuration);
      const url = await selectItem(page, E2E_ITEM_NUMBERS.runFailed);
      await page
        .getByTestId('decision-detail')
        .getByRole('button', { name: 'Unstick', exact: true })
        .click();
      const context = page.getByRole('textbox', { name: /Optional context/ });
      await expect(context).toHaveValue(
        '#9002 fix(watcher): stop double-counting streamed cache reads',
      );
      await context.fill('#9002: diagnose the failed E2E check only');
      await page.getByRole('button', { name: 'Dispatch', exact: true }).click();
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      const effects = await journal(request);
      expect(effects).toHaveLength(expectedEffectsCount);
      expect(effects[0]).toMatchObject({
        method: 'POST',
        path: pathFor('issues'),
        rejected,
        body: { labels: ['automation:unstick-prs'] },
      });
      if (!rejected) {
        // The App creates the audit anchor; the operator's context is their
        // own marked comment, posted before the runbook is admitted.
        expect(effects[1]).toEqual({
          method: 'POST',
          path: pathFor('issues/9012/comments'),
          body: {
            body: consoleReply(
              'Context: #9002: diagnose the failed E2E check only',
            ),
          },
          rejected: false,
        });
      }
      expect(effects.slice(rejected ? 1 : 2)).toEqual(expectedClaims);
      await expect.poll(() => readTaskAdmission(9012)).toMatchObject(admission);
      expect(
        (await readTaskAdmission(E2E_ITEM_NUMBERS.runFailed)).run,
      ).toBeUndefined();
      await expectScope(page, url);
    });
  }

  test('Open task follows the phone route into authoritative history and its deliverable', async ({
    page,
  }) => {
    await seedTaskDeliverableHistory();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?repo=${REPO_QUERY}`);
    await page
      .getByTestId(`live-run-group-${E2E_ITEM_NUMBERS.duplicateDispatch}`)
      .getByTestId('current-run-primary-action')
      .first()
      .click();
    await expect(page).toHaveURL(
      `/task/${REPOSITORY}/${E2E_ITEM_NUMBERS.duplicateDispatch}`,
    );
    const card = page.getByTestId('item-page');
    await expect(card.getByTestId('logical-work-state')).toHaveText('anomaly');
    await expect(
      card.getByText('authoritative state rev 2', { exact: true }),
    ).toBeVisible();
    await expect(card.getByTestId('runs-section')).toContainText(
      'Run timeline (3)',
    );
    const completed = card.getByTestId(`audit-run-${REPOSITORY}#9008/r0`);
    await expect(completed.getByTestId('run-state')).toHaveText('finished');
    await expect(
      completed.getByTestId(`run-events-${REPOSITORY}#9008/r0`),
    ).toContainText('(reported)');
    await expect(completed.getByTestId('run-result')).toContainText(
      'Delivered the repo filter chips',
    );
    await expect(completed.getByRole('link')).toHaveAttribute(
      'href',
      `https://github.com/${REPOSITORY}/pull/9420`,
    );
    await expect(
      card
        .getByTestId(`audit-run-${REPOSITORY}#9008/r1`)
        .getByTestId('run-state'),
    ).toHaveText('running');
    await expect(
      card
        .getByTestId(`audit-run-${REPOSITORY}#9008/r2`)
        .getByTestId('run-state'),
    ).toHaveText('pending');
  });
});

test('answers an interactive screen on an issue without posting to GitHub', async ({
  page,
  request,
}, testInfo) => {
  const issue = E2E_ITEM_NUMBERS.humanNeeded;
  const prompt = 'Which retention window should I use?';
  const runId = await seedGithubPark(
    issue,
    `I posted the question.\n\nHuman ask: ${prompt}`,
  );
  await updateDashboardAnchor({ issue, labels: ['status:needs-human'] });
  const button = (id: string, label: string, variant?: string) => [
    { id: `${id}-label`, component: 'Text', text: label },
    {
      id,
      component: 'Button',
      ...(variant && { variant }),
      child: `${id}-label`,
      action: { event: { name: id } },
    },
  ];
  const cleanup = await seedQuestion(
    {
      requestId: 'retention',
      prompt,
      surface: {
        version: '1.0',
        createSurface: {
          surfaceId: 'retention',
          catalogId: 'lcars.jlapenna.net:question/v1',
          components: [
            {
              id: 'root',
              component: 'Column',
              children: ['why', 'notes', 'actions'],
            },
            {
              id: 'why',
              component: 'Text',
              text: 'Longer windows cost more storage.',
            },
            {
              id: 'notes',
              component: 'TextField',
              label: 'Notes',
              value: { '@path': '/notes' },
            },
            { id: 'actions', component: 'Row', children: ['keep30', 'keep90'] },
            ...button('keep30', 'Keep 30 days', 'primary'),
            ...button('keep90', 'Keep 90 days'),
          ],
        },
      },
    },
    runId,
  );
  try {
    await page.setViewportSize({ width: 390, height: 900 });
    // The task page shows the question in place of the plain answer.
    await page.goto(`/work?focus=${REPO_QUERY}%23${issue}`);
    await expect(page.getByRole('form', { name: prompt })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Answer agent' }),
    ).toHaveCount(0);
    // The recommended answer stands out from the other one.
    const paint = (name: string) =>
      page
        .getByRole('button', { name })
        .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(await paint('Keep 30 days')).not.toBe(await paint('Keep 90 days'));
    await testInfo.attach('issue-question-task', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    await page.goto(`/inbox?item=${REPO_QUERY}%23${issue}`);
    const form = page.getByRole('form', { name: prompt });
    await expect(form).toBeVisible();
    await testInfo.attach('issue-question-inbox', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    await form.getByLabel('Notes').fill('Storage is cheap');
    await form.getByRole('button', { name: 'Keep 90 days' }).click();
    await expect
      .poll(async () => (await readTaskAdmission(issue)).run?.params)
      .toMatchObject({ mode: 'reply', replyExpectedParkedRunId: runId });
    const { run } = await readTaskAdmission(issue);
    expect(JSON.parse(String(run?.params?.['reply']))).toEqual({
      question: prompt,
      action: 'keep90',
      values: { notes: 'Storage is cheap' },
    });
    expect(
      (await journal(request)).filter(({ path }) => path.endsWith('/comments')),
    ).toEqual([]);
  } finally {
    await cleanup();
  }
});
