import { expect, test } from '@playwright/test';

import {
  E2E_ISSUE_AGENT_SESSION_ID,
  E2E_ITEM_NUMBERS,
  usePopulatedFixtures,
} from './seed';
import { expectMobileBridgeHeader } from './util/console-layout';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import {
  E2E_FIXTURE_REPOSITORY,
  readActiveOrchestratorRun,
} from './util/orchestrator-seed';

/**
 * #40: the initial LCARS redesign coverage used an empty environment, so
 * terracotta (failed), mustard (timeout), jade (success), magenta
 * (review-requested), and the whole `ACTION_COLORS` badge set had never been
 * exercised against populated data.
 *
 * These drive the same pages against the populated fixture set (see
 * `lib/e2e-github-fixtures.ts`) so each state and its interactions are covered.
 */

useE2eAdminBeforeEach();
usePopulatedFixtures();

test.describe('populated dashboard', () => {
  // Agents' run titles open the item page, or the run's preview on Agents
  // when it has none, on a phone and a desktop alike.
  for (const width of [390, 1280]) {
    test(`keeps Agents task titles onsite at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const testId of ['live-run-issue-link', 'recent-run-issue-link']) {
        await page.goto('/agents');
        const workspace = page.getByRole('region', {
          name: 'Agent operations',
        });
        const title = workspace.getByTestId(testId).first();
        await expect(title).toBeVisible();
        await expect(title).toHaveAttribute(
          'href',
          /^\/agents\?repo=.+&sel=run%3A.+$/,
        );
        await expect(title).not.toHaveAttribute('target', '_blank');
        for (const link of await workspace
          .locator('a[href^="https://github.com/"]')
          .all()) {
          await expect(link).toContainText('GitHub');
        }
        const href = await title.getAttribute('href');
        await title.click();
        await expect(page).toHaveURL(
          (url) => `${url.pathname}${url.search}` === href,
        );
        {
          const detail = page.getByTestId('bridge-detail');
          await expect(detail).toBeVisible();
          await expect(
            detail.getByTestId(
              testId === 'live-run-issue-link'
                ? 'current-run-row'
                : 'finished-run-row',
            ),
          ).toBeVisible();
          const back = detail.getByRole('link', { name: '← All activity' });
          const backHref = await back.getAttribute('href');
          await expect(back).toHaveAttribute('href', /^\/agents\?repo=.+$/);
          await back.click();
          await expect(page).toHaveURL(
            (url) => `${url.pathname}${url.search}` === backHref,
          );
          await expect(page.getByTestId('bridge-detail')).toHaveCount(0);
        }
      }
    });
  }

  for (const path of ['/agents']) {
    test(`expires projected fleet capacity locally on ${path} while dashboard streaming is denied`, async ({
      page,
    }) => {
      await page.route('**/api/dashboard/stream', (route) =>
        route.fulfill({ status: 401, body: 'denied' }),
      );
      await page.clock.install();
      await page.goto(path);
      await expect(page.getByTestId('fleet-chip')).toHaveText(
        '2 GitHub runners online (1 running) · Direct executor ready (limit 3)',
      );
      await page.clock.fastForward(195_000);
      await expect(page.getByTestId('fleet-chip')).toHaveText(
        'GitHub runner status unavailable · Direct executor status unavailable',
      );
      await expect(page.getByTestId('metric-runner-occupancy')).toHaveCount(0);
    });
  }

  // A run in flight previews on Bridge; a finished run without a session
  // page previews on Sessions (docs/console-information-architecture.md).
  const RUN_HOMES = [
    {
      path: '/',
      list: 'current-work',
      row: 'current-run-row',
      select: /^\/\?(.+&)?sel=run%3A.+$/,
      back: /^\/(\?.*)?$/,
      backLabel: '← All activity',
    },
    {
      path: '/sessions',
      list: 'finished-runs',
      row: 'finished-run-row',
      select: /^\/sessions\?(.+&)?sel=run%3A.+$/,
      back: /^\/sessions(\?.*)?$/,
      backLabel: '← Finished runs',
    },
  ];

  for (const width of [390, 1280]) {
    test(`keeps run titles onsite on their homes at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const { path, list } of RUN_HOMES) {
        await page.goto(path);
        const section = page.getByTestId(list);
        const title = section.getByTestId('bridge-row-select').first();
        await expect(title).toBeVisible();
        await expect(title).toHaveAttribute('href', /^\/[^/]/);
        await expect(title).not.toHaveAttribute('target', '_blank');
        for (const link of await section
          .locator('a[href^="https://github.com/"]')
          .all()) {
          await expect(link).toContainText('GitHub');
        }
      }
    });
  }

  for (const { path, list, row, select, back, backLabel } of RUN_HOMES) {
    test(`previews a run in the desktop pane on ${path}`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(path);
      const selectable = page
        .getByTestId(list)
        .locator('a[data-testid="bridge-row-select"][href*="sel=run%3A"]')
        .first();
      await expect(selectable).toHaveAttribute('href', select);
      const href = new URL(
        (await selectable.getAttribute('href')) ?? '',
        'http://console.test',
      );
      await selectable.click();
      // Before hydration the link carries its phone target, a canonical run
      // address that may also name the run's repository; after it, the
      // pane's. Either opens the same run on this page.
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === href.pathname &&
          url.searchParams.get('sel') === href.searchParams.get('sel'),
      );
      const detail = page.getByTestId('bridge-detail');
      await expect(detail).toBeVisible();
      await expect(detail.getByTestId(row)).toBeVisible();
      const backLink = detail.getByRole('link', { name: backLabel });
      await expect(backLink).toHaveAttribute('href', back);
      const backHref = await backLink.getAttribute('href');
      await backLink.click();
      await expect(page).toHaveURL(
        (url) => `${url.pathname}${url.search}` === backHref,
      );
      await expect(page.getByTestId('bridge-detail')).toHaveCount(0);
    });
  }

  test('expires projected fleet capacity locally on the Bridge while dashboard streaming is denied', async ({
    page,
  }) => {
    await page.route('**/api/dashboard/stream', (route) =>
      route.fulfill({ status: 401, body: 'denied' }),
    );
    await page.clock.install();
    await page.goto('/');
    // The figure counts the ARC runners and says so; the chip beside it adds
    // only the direct executor.
    await expect(page.getByTestId('readout-shuttlebay')).toContainText(
      'ARC runners online / capacity',
    );
    await expect(
      page.getByTestId('readout-shuttlebay').getByTestId('fleet-chip'),
    ).toHaveText('Direct executor ready (limit 3)');
    await expect(page.getByTestId('fleet-online')).toHaveText(/^2( \/ \d+)?$/);
    // The busy runners stay beside the figure, as the old chip read them.
    await expect(page.getByTestId('fleet-busy')).toHaveText('(1 running)');
    await page.clock.fastForward(195_000);
    await expect(
      page.getByTestId('readout-shuttlebay').getByTestId('fleet-chip'),
    ).toHaveText('Direct executor status unavailable');
    await expect(page.getByTestId('fleet-online')).toHaveText('—');
    await expect(page.getByTestId('fleet-busy')).toHaveCount(0);
  });

  test('renders each Inbox reason against real items', async ({ page }) => {
    await page.goto('/inbox');

    // The Inbox intentionally exposes one highest-priority semantic reason
    // per row. Deploy-wait-only work remains in the compact tier below.
    for (const label of [
      'Human needed',
      'Ready for agent',
      'Run failed',
      'Review requested',
      'Silent error',
    ]) {
      await expect(page.getByText(label).first()).toBeVisible();
    }
    // Agent-owned merge blockers (unresolved review threads, behind branches,
    // merge conflicts) stay out of the human Decision Inbox unless explicitly
    // parked (`status:needs-human`).
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.mergeBlockedThreads}`),
    ).toHaveCount(0);
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.readyForAgent}`),
    ).toBeVisible();

    // The silent-error tier only exists because a run's joined session doc
    // contradicts its green conclusion — assert the diagnosis text, not just
    // the badge, since that join is the fragile half.
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.silentError}`)
      .getByRole('link')
      .click();
    await expect(page.getByTestId('silent-error-diagnosis')).toBeVisible();

    // Deploy-wait-only work remains on the Bridge overview.
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Post-Deploy Actions' }),
    ).toBeVisible();
  });

  test('surfaces per-item detail that only appears on populated cards', async ({
    page,
  }) => {
    await page.goto('/inbox');

    // `.first()`: the same title also appears on this item's run row in the
    // In Flight panel, which is itself the join working.
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`),
    ).toBeVisible();
    // Failing-check list (run-failed) and the mergeable-state warning
    // (review-requested, `behind`) are detail states no screenshot had
    // shown before the master/detail workspace.
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.runFailed}`)
      .getByRole('link')
      .click();
    await expect(page.getByText(/^Failed: /).first()).toBeVisible();

    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link')
      .click();
    await expect(page.getByText(/Base branch has moved/).first()).toBeVisible();

    // A PR blocked only by unresolved review threads stays out of the human
    // Inbox; PR remediation owns it.
    await expect(
      page.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.mergeBlockedThreads}`),
    ).toHaveCount(0);

    // Claimed work retains its native status-comment preview, but the retired
    // GitHub-comment-derived live resume command is not rendered.
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
      .getByRole('link')
      .click();
    await expect(
      page.getByText(
        'Parking this — 30 days and 90 days have different storage-cost profiles and I should not pick for you.',
      ),
    ).toBeVisible();
    await expect(
      page.getByText(/claude-agent-session(?:\.sh)? resume/),
    ).toHaveCount(0);
  });

  test('retrigger uses the server-owned Work admission', async ({ page }) => {
    await page.goto('/inbox');
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
      .getByRole('link')
      .click();
    const detail = page.getByTestId('decision-detail');

    const retrigger = detail.getByRole('button', { name: 'Retrigger' });
    await retrigger.click();
    await page.getByRole('button', { name: 'Retrigger now' }).click();
    await expect(page.getByText('#9001 retriggered')).toBeVisible();
    await expect
      .poll(() =>
        readActiveOrchestratorRun({
          issue: E2E_ITEM_NUMBERS.humanNeeded,
          repository: E2E_FIXTURE_REPOSITORY,
        }),
      )
      .toMatchObject({ pipeline: 'claude', state: 'running' });
    await expect(retrigger).toBeEnabled();
  });

  test('edits issue content from the shared three-dot menu across dashboard surfaces', async ({
    page,
  }) => {
    const updatedTitle = 'Choose the archive retention window';
    const updatedBody = 'Pick 30 or 90 days before the watcher ships.';

    await page.goto('/inbox');
    await page
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.humanNeeded}`)
      .getByRole('link')
      .click();
    const detail = page.getByTestId('decision-detail');
    await detail
      .getByRole('button', { name: 'More actions for #9001' })
      .click();
    await page.getByRole('menuitem', { name: 'Edit issue' }).click();

    const editor = page.getByRole('dialog', { name: 'Edit #9001' });
    await expect(editor.getByLabel('Title')).toHaveValue(
      'Decide the retention window for archived agent transcripts',
    );
    await expect(editor.getByLabel('Body')).toHaveValue(
      'The archive TTL was never settled. Needs a call before the watcher ships.',
    );
    await editor.getByLabel('Title').fill(updatedTitle);
    await editor.getByLabel('Body').fill(updatedBody);
    await editor.getByRole('button', { name: 'Save changes' }).click();

    await expect(page.getByText('#9001 updated')).toBeVisible();
    await expect(editor).toBeHidden();
    await expect(detail.getByText(updatedTitle)).toBeVisible();

    // The canonical task detail is a separate route backed by a direct
    // issue lookup rather than the open-item board, but it exposes the same
    // mutation menu and persisted content too.
    await page.goto(
      `/task/supersprinklesracing/sprinkles/${E2E_ITEM_NUMBERS.humanNeeded}`,
    );
    await page.getByRole('button', { name: 'More actions for #9001' }).click();
    await page.getByRole('menuitem', { name: 'Edit issue' }).click();
    const taskEditor = page.getByRole('dialog', { name: 'Edit #9001' });
    await expect(taskEditor.getByLabel('Title')).toHaveValue(updatedTitle);
    await expect(taskEditor.getByLabel('Body')).toHaveValue(updatedBody);
    await taskEditor.getByRole('button', { name: 'Cancel' }).click();

    // Claimed-but-idle rows are the remaining ActionItem surface and carry
    // the shared overflow menu alongside their optional session link. #9001
    // is not one of them: it is human-assigned and handed back
    // (status:needs-human), so the fleet is not its sole idle owner and
    // Work's Claimed, idle section does not report it as a stale claim.
    // #9005 is - fleet assignee only, no hand-back, no live run.
    await page.goto('/work');
    const claimedIdle = page
      .getByTestId('work-claimed-idle')
      .getByTestId('claimed-idle-section');
    await expect(
      claimedIdle.getByRole('button', { name: 'More actions for #9001' }),
    ).toHaveCount(0);
    await claimedIdle
      .getByRole('button', {
        name: `More actions for #${E2E_ITEM_NUMBERS.silentError}`,
      })
      .click();
    await page.getByRole('menuitem', { name: 'Edit issue' }).click();
    const claimedEditor = page.getByRole('dialog', {
      name: `Edit #${E2E_ITEM_NUMBERS.silentError}`,
    });
    await expect(claimedEditor.getByLabel('Title')).toHaveValue(
      'chore(telemetry): prune expired session docs',
    );
    await claimedEditor.getByRole('button', { name: 'Cancel' }).click();
  });

  test('shows live runs on Bridge and outcome statuses on Sessions', async ({
    page,
  }) => {
    await page.goto('/');

    // Live: a running row (with its elapsed/turn gauges) and a queued row
    // stalled past the threshold, which is what drives the queue alert.
    await expect(page.getByTestId('queue-health-alert')).toBeVisible();
    await expect(
      page.getByTestId('readout-shuttlebay').getByTestId('fleet-chip'),
    ).toHaveText('Direct executor ready (limit 3)');

    // #306: the fixture's duplicate live attempt on the same issue/pipeline
    // is no longer collapsed away - both rows render, grouped under one
    // visible duplicate-attempt anomaly, never silently reduced to one.
    const duplicateGroup = page.getByTestId(
      `live-run-group-${E2E_ITEM_NUMBERS.duplicateDispatch}`,
    );
    await expect(duplicateGroup).toBeVisible();
    await expect(duplicateGroup.getByTestId('current-run-row')).toHaveCount(2);
    await expect(duplicateGroup).not.toContainText('[dispatch:');
    const duplicateAlert = page.getByTestId(
      `live-run-group-${E2E_ITEM_NUMBERS.duplicateDispatch}-duplicate`,
    );
    await expect(duplicateAlert).toBeVisible();
    await expect(duplicateAlert).toContainText('2 claude');

    // The live run's lifecycle line: logical tasks beside the fleet queue;
    // under it, the shown runs' queue depth and agents running.
    await expect(page.getByTestId('queue-lifecycle')).toBeVisible();
    await expect(page.getByTestId('metric-logical-tasks')).toBeVisible();
    await expect(page.getByTestId('metric-queued-attempts')).toHaveText(
      /^\d+$/,
    );
    await expect(page.getByTestId('metric-running-attempts')).toHaveText(
      /^\d+ running runs?$/,
    );
    await expect(page.getByTestId('dispatch-agents-running')).toContainText(
      'CLI session',
    );

    await page.getByRole('link', { name: 'Run outcomes →' }).click();
    await expect(page).toHaveURL('/sessions');
    const recent = page
      .getByTestId('finished-runs')
      .getByTestId('recent-outcomes');
    await expect(recent).toBeVisible();

    // success / failed / timeout: the three data colors #40 calls out as
    // never having been seen.
    await expect(recent.getByText('success').first()).toBeVisible();
    await expect(recent.getByText('failed').first()).toBeVisible();
    await expect(recent.getByText('timeout').first()).toBeVisible();
    // The completions table carries the agent column (design/fleet-console.html).
    await expect(
      recent.getByText('opencode', { exact: true }).first(),
    ).toBeVisible();
  });

  test('pages the Sessions outcome history behind the newest outcomes', async ({
    page,
  }) => {
    // A cursor after every seeded run reads the whole fixture feed as one
    // older page, through the store's real cursor query.
    const cursor = Buffer.from(
      JSON.stringify(['9999-12-31T23:59:59.999Z', 'zzzz']),
    ).toString('base64url');
    await page.goto(`/sessions?outcomes=${cursor}`);

    const outcomes = page
      .getByTestId('finished-runs')
      .getByTestId('recent-outcomes');
    await expect(outcomes).toContainText('Earlier completions');
    expect(
      await outcomes.getByTestId('finished-run-row').count(),
    ).toBeGreaterThan(0);
    // A row selects its session or preview; its item page stays a link.
    await expect(
      outcomes.getByTestId('finished-run-item-link').first(),
    ).toHaveAttribute('href', /^\/(work|task)\//);
    const newest = outcomes.getByRole('link', { name: '← Newest outcomes' });
    await expect(newest).toHaveAttribute('href', '/sessions');
    // The fixture feed fits one page, so the history ends here.
    await expect(
      outcomes.getByRole('link', { name: 'Older outcomes →' }),
    ).toHaveCount(0);
  });

  test("narrows Sessions' finished runs by their own window, all by default", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/sessions');
    const finished = page.getByTestId('finished-runs');
    const windows = finished.getByRole('navigation', {
      name: 'Finished runs window',
    });
    await expect(
      windows.getByRole('link', { name: 'all', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(finished.getByTestId('finished-runs-freshness')).toBeVisible();
    await windows.getByRole('link', { name: '24h', exact: true }).click();
    await expect(page).toHaveURL('/sessions?window=24h');
    await expect(
      windows.getByRole('link', { name: '24h', exact: true }),
    ).toHaveAttribute('aria-current', 'page');

    // A filter change keeps the window and the previewed run, as the retired
    // Agents toolbar did.
    await page.goto('/sessions?window=7d&sel=run%3Aunknown');
    await page.getByLabel('Find', { exact: true }).fill('zzz-no-match');
    await page.getByLabel('Find', { exact: true }).press('Enter');
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('window') === '7d' &&
        url.searchParams.get('sel') === 'run:unknown' &&
        url.searchParams.get('q') === 'zzz-no-match',
    );
  });

  test('the primary Open task action opens the selected run in the desktop Bridge pane', async ({
    page,
  }) => {
    await page.goto('/');

    const duplicateGroup = page.getByTestId(
      `live-run-group-${E2E_ITEM_NUMBERS.duplicateDispatch}`,
    );
    const primaryAction = duplicateGroup
      .getByTestId('current-run-primary-action')
      .first();
    // The run's reference is its primary action (design/fleet-console.html).
    await expect(primaryAction).toHaveText(
      `sprinkles#${E2E_ITEM_NUMBERS.duplicateDispatch}`,
    );
    await primaryAction.click();

    await expect(page).toHaveURL(/\bsel=run%3A/);
    await expect(duplicateGroup).toBeVisible();
    const detail = page.getByTestId('preview-detail');
    await expect(detail.getByTestId('bridge-detail')).toBeVisible();
    await expect(
      detail.getByRole('link', {
        name: `#${E2E_ITEM_NUMBERS.duplicateDispatch}: feat(console): repo filter chips`,
      }),
    ).toBeVisible();

    await page
      .getByTestId('preview-list')
      .getByTestId('cli-session-link')
      .first()
      .click();
    await expect(page).toHaveURL(/\bsel=session%3A/);
    await expect(
      detail.getByRole('link', { name: 'E2E fixture: live CLI session' }),
    ).toBeVisible();
  });

  test('the primary Open task action keeps its canonical navigation on mobile (#306)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    const duplicateGroup = page.getByTestId(
      `live-run-group-${E2E_ITEM_NUMBERS.duplicateDispatch}`,
    );
    const primaryAction = duplicateGroup
      .getByTestId('current-run-primary-action')
      .first();
    await primaryAction.click();

    await expect(page).toHaveURL(
      new RegExp(
        `/task/supersprinklesracing/sprinkles/${E2E_ITEM_NUMBERS.duplicateDispatch}$`,
      ),
    );

    const card = page.getByTestId('item-page');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('logical-work-state')).toHaveText('anomaly');

    // Both native Runs remain visible on the canonical task page too. The
    // anomaly comes from durable Task/Run state, not a hosted-attempt title
    // marker or an Actions API lookup.
    const runs = card.getByTestId('runs-section');
    await expect(runs).toContainText('Run timeline (2)');
    await expect(runs.getByText(/pending/).first()).toBeVisible();
    await expect(runs.getByText(/running/).first()).toBeVisible();

    const anomalies = card.getByTestId('logical-work-anomalies');
    await expect(anomalies).toContainText('2 claude runs');

    // The populated fixture is a real authoritative Task/Run record, so this
    // path cannot fall back to legacy GitHub workflow identity.
    await expect(card).toContainText('authoritative state rev 1');
  });

  test('renders the sessions archive and an issue-agent detail page', async ({
    page,
  }) => {
    await page.goto('/sessions');

    const row = page.getByTestId(`session-row-${E2E_ISSUE_AGENT_SESSION_ID}`);
    await expect(row).toBeVisible();
    // The `agent` source badge — the issue-agent half of SourceBadge, which
    // no seeded fixture produced before this one. `exact` because the
    // session title contains the substring "issue-agent" too.
    await expect(row.getByText('agent', { exact: true })).toBeVisible();
    const nativeRunId = `supersprinklesracing/sprinkles#${E2E_ITEM_NUMBERS.silentError}/r1`;
    await expect(row.getByText(nativeRunId, { exact: true })).toBeVisible();
    await expect(row.getByRole('link', { name: /run/ })).toHaveCount(0);

    await page.goto(`/sessions/${E2E_ISSUE_AGENT_SESSION_ID}`);
    const header = page.getByTestId('session-header');
    await expect(header).toBeVisible();
    await expect(header.getByText('agent', { exact: true })).toBeVisible();
    // The stat grid, rendered against a real doc rather than a unit-test
    // fixture: model, turns, tokens, cost, and the issue-agent-only Run /
    // Issue links.
    await expect(header.getByText('claude-opus-5')).toBeVisible();
    // `exact`, and the post-#111 label: the stat grid now says
    // "Cost-weighted tokens", so a substring match on "Cost" hits that
    // label, the "Cost" field, and the weighted total in the value itself.
    await expect(
      header.getByText('Cost-weighted tokens', { exact: true }),
    ).toBeVisible();
    await expect(header.getByText('Cost', { exact: true })).toBeVisible();
    await expect(
      header.getByRole('link', {
        name: `GitHub #${E2E_ITEM_NUMBERS.silentError}`,
        exact: true,
      }),
    ).toBeVisible();
  });

  test('keeps older issue groups behind one phone disclosure @sessions-mobile-history', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/sessions');

    const disclosure = page.getByTestId('issue-grouped-sessions');
    const visibleGroups = disclosure.locator(
      '[data-testid^="issue-group-"]:visible',
    );
    await expect(visibleGroups).toHaveCount(5);

    const toggle = disclosure.getByRole('button', {
      name: 'Show 6 older issue groups',
    });
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(disclosure).toHaveAttribute('data-expanded', 'true');
    await expect(visibleGroups).toHaveCount(11);
    await disclosure
      .getByRole('button', { name: 'Show fewer issue groups' })
      .click();
    await expect(visibleGroups).toHaveCount(5);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
});

test.describe('responsive decision inbox', () => {
  test('keeps the Bridge focused on overview work', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Bridge' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Decision Inbox' }),
    ).toHaveCount(0);
    const header = page.locator(
      '.console-header[data-current="deck"]:not([data-streaming-fallback])',
    );
    await expect(header.getByRole('link', { name: 'Bridge' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(header.getByRole('link', { name: 'Inbox' })).toBeVisible();
  });

  test('keeps list selection URL-addressable on desktop', async ({ page }) => {
    await page.goto('/inbox');

    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    const header = page.locator(
      '.console-header[data-current="inbox"]:not([data-streaming-fallback])',
    );
    await expect(
      header.getByRole('heading', { level: 1, name: 'Decision Inbox' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    // The decision list is full width until a decision is selected
    // (design/fleet-console.html).
    await expect(workspace.getByTestId('decision-detail')).toBeHidden();

    await workspace
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link')
      .click();
    await expect(workspace.getByTestId('decision-detail')).toBeVisible();

    await expect(page).toHaveURL(
      new RegExp(`\\bitem=[^&]*${E2E_ITEM_NUMBERS.reviewRequested}`),
    );
    await expect(
      workspace.getByText('Base branch has moved', { exact: false }),
    ).toBeVisible();
  });

  test('keeps a loaded item inspectable after it leaves the decision queue', async ({
    page,
  }) => {
    await page.goto(
      `/inbox?item=supersprinklesracing%2Fsprinkles%23${E2E_ITEM_NUMBERS.postDeploy}`,
    );

    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    await expect(
      workspace.getByText(
        'Verify the session-cost budget alert after the next deploy',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      workspace.getByRole('heading', { name: 'Item unavailable' }),
    ).toHaveCount(0);
    await expect(
      workspace.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.postDeploy}`),
    ).toHaveCount(0);
  });

  test('preserves repository scope between Deck and Inbox navigation', async ({
    page,
  }) => {
    const repoQuery = 'supersprinklesracing%2Fsprinkles';
    await page.goto(`/?repo=${repoQuery}`);

    const header = page.locator(
      '.console-header:not([data-streaming-fallback])',
    );
    const inboxLink = header.getByRole('link', { name: 'Inbox' });
    await expect(inboxLink).toHaveAttribute('href', `/inbox?repo=${repoQuery}`);
    await inboxLink.click();
    await expect(page).toHaveURL(new RegExp(`/inbox\\?repo=${repoQuery}$`));
    await expect(header.getByRole('link', { name: 'Bridge' })).toHaveAttribute(
      'href',
      `/?repo=${repoQuery}`,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'More console options' }).click();
    const menu = page.getByRole('menu');
    await expect(
      menu.getByRole('menuitem', { name: 'Bridge' }),
    ).toHaveAttribute('href', `/?repo=${repoQuery}`);
    await expect(menu.getByRole('menuitem', { name: 'Inbox' })).toHaveAttribute(
      'href',
      `/inbox?repo=${repoQuery}`,
    );
  });

  test('keeps the Inbox workspace and navigation usable on a tablet', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/inbox');

    const header = page.locator(
      '.console-header[data-current="inbox"]:not([data-streaming-fallback])',
    );
    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    await expect(header).toBeVisible();
    await expect(header.getByRole('link', { name: 'Inbox' })).toBeVisible();
    await expect(header.getByRole('link', { name: 'Bridge' })).toBeVisible();
    await expect(
      header.getByRole('link', { name: 'Shuttlebay' }),
    ).toBeVisible();
    await expect(workspace.getByTestId('decision-list')).toBeVisible();
    // The detail column opens beside the list once a decision is selected.
    await workspace
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link')
      .click();
    await expect(workspace.getByTestId('decision-detail')).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.getByRole('button', { name: 'More console options' }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: 'Bridge' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Inbox' })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('exposes an operable keyboard and semantic Inbox workflow', async ({
    page,
  }) => {
    await page.goto('/inbox');

    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    const rowLink = workspace
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link');
    await rowLink.focus();
    await expect(rowLink).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(
      new RegExp(`\\bitem=[^&]*${E2E_ITEM_NUMBERS.reviewRequested}`),
    );

    const filter = workspace.getByRole('button', { name: 'Filter and sort' });
    await filter.focus();
    const selectedItemUrl = page.url();
    await page.keyboard.press('j');
    await page.keyboard.press('/');
    await expect(filter).toBeFocused();
    await expect(page).toHaveURL(selectedItemUrl);

    await page.keyboard.press('Enter');
    const choices = page.getByRole('menuitem');
    await expect(choices).toHaveCount(11);
    await expect(
      page.getByRole('menuitem', { name: 'Pending decisions' }),
    ).toHaveAttribute('aria-current', 'true');
    await expect(
      page.getByRole('menuitem', { name: 'Ready for agent' }),
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: 'Report ready' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filter).toBeFocused();
  });

  test('uses a list-to-detail flow on a phone viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/inbox');

    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    const header = page.locator(
      '.console-header[data-current="inbox"]:not([data-streaming-fallback])',
    );
    // The shared title-inside-the-elbow header now owns Inbox identity at every
    // viewport; route navigation remains available inside its overflow menu.
    await expectMobileBridgeHeader(header);
    await expect(
      header.getByRole('heading', { name: 'Decision Inbox' }),
    ).toBeVisible();
    await expect(workspace.getByTestId('decision-list')).toBeVisible();
    await expect(workspace.getByTestId('decision-detail')).toBeHidden();
    await expect(
      workspace.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`),
    ).toBeVisible();

    await expect(page.getByTestId('inbox-mobile-command-deck')).toHaveCount(0);

    const freshness = page.getByTestId('mobile-data-freshness');
    await expect(freshness).toBeVisible();
    await expect(freshness).toHaveText(/^Updated /);
    expect(
      await freshness.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);

    const runningRow = workspace.getByTestId(
      `queue-row-${E2E_ITEM_NUMBERS.runFailed}`,
    );
    await expect(
      runningRow.getByRole('status', { name: 'CI running' }),
    ).toBeVisible();
    await expect(runningRow.locator('.ci-running-badge')).toHaveCount(0);

    // The FIND field (its label, input and refine controls) as one box.
    const search = workspace.locator('.decision-search-input', {
      has: page.getByRole('textbox', { name: 'Search the Inbox' }),
    });
    const searchBounds = await search.boundingBox();
    const workspaceBounds = await workspace.boundingBox();
    expect(workspaceBounds).not.toBeNull();
    // Search fills the inset workspace, rather than consuming the page gutter.
    expect(searchBounds?.width).toBeGreaterThan(
      (workspaceBounds?.width ?? 0) - 32,
    );
    await expect(
      workspace.getByRole('button', { name: 'Filter and sort' }),
    ).toHaveCSS('min-height', '44px');

    await workspace.getByRole('button', { name: 'Filter and sort' }).click();
    const filterItems = page.getByRole('menuitem');
    const undersizedFilterItems = await filterItems.evaluateAll((elements) =>
      elements
        .map((element) => element.getBoundingClientRect().height)
        .filter((height) => height < 44),
    );
    expect(undersizedFilterItems).toEqual([]);
    await page.getByRole('menuitem', { name: 'Newest update' }).click();
    await expect(page).toHaveURL(/sort=newest/);

    await page.getByRole('button', { name: 'More console options' }).click();
    const menu = page.getByRole('menu');
    await expect(
      menu.getByRole('menuitem', { name: 'Shuttlebay' }),
    ).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await page.keyboard.press('Escape');

    await workspace
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link')
      .click();

    await expect(workspace.getByTestId('decision-list')).toBeHidden();
    await expect(workspace.getByTestId('decision-detail')).toBeVisible();
    await expect(header).toBeVisible();
    await expect(freshness).toBeVisible();
    await expect(workspace.locator('.decision-mobile-bar')).toHaveCSS(
      'height',
      '52px',
    );
    await expect(workspace.getByTestId('item-summary-identity')).toBeHidden();
    await expect(workspace.getByTestId('decision-mobile-identity')).toHaveText(
      `sprinkles / #${E2E_ITEM_NUMBERS.reviewRequested}`,
    );
    const replyInput = workspace.getByPlaceholder(/Reply/);
    await expect(replyInput).toBeVisible();
    expect((await replyInput.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(
      (await workspace.getByRole('button', { name: 'Reply' }).boundingBox())
        ?.height,
    ).toBeGreaterThanOrEqual(44);
    const backLink = workspace.getByRole('link', {
      name: 'Back to Inbox list',
      exact: true,
    });
    await expect(backLink).toBeVisible();

    await backLink.click();
    await expect(page).not.toHaveURL(/\bitem=/);
    await expect(workspace.getByTestId('decision-list')).toBeVisible();
  });

  for (const viewport of [
    { width: 320, height: 720 },
    { width: 390, height: 844 },
  ]) {
    test(`keeps the action-first Bridge usable at ${viewport.width}px @mobile-deep`, async ({
      page,
    }) => {
      const browserErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') browserErrors.push(message.text());
      });
      page.on('pageerror', (error) => browserErrors.push(error.message));

      await page.setViewportSize(viewport);
      await page.goto('/');

      const header = page.locator(
        '.console-header[data-current="deck"]:not([data-streaming-fallback])',
      );
      await expect(header).toBeVisible();
      await expect(header.getByRole('link', { name: 'Bridge' })).toBeHidden();
      await expect(header.getByRole('link', { name: 'Inbox' })).toBeHidden();
      await expectMobileBridgeHeader(header);
      await expect(
        page.getByRole('region', { name: 'Decision Inbox' }),
      ).toHaveCount(0);
      await expect(page.getByTestId('deck-inbox-summary')).toBeVisible();
      await expect(page.getByTestId('current-work')).toBeVisible();
      await expect(
        page.getByRole('link', { name: 'Run outcomes →' }),
      ).toBeVisible();
      await expect(page.getByTestId('finished-run-row')).toHaveCount(0);

      const directActions = page.locator(
        '.decision-summary__action:visible, .operations-panel a:visible, .operations-panel button:visible',
      );
      expect(await directActions.count()).toBeGreaterThan(1);
      const badActions = await directActions.evaluateAll((elements) =>
        elements
          .map((element) => {
            const box = element.getBoundingClientRect();
            return {
              label: element.textContent?.trim() ?? element.tagName,
              width: box.width,
              height: box.height,
              left: box.left,
              right: box.right,
            };
          })
          .filter(
            ({ width, height, left, right }) =>
              width < 44 ||
              height < 44 ||
              left < -0.5 ||
              right > window.innerWidth + 0.5,
          ),
      );
      expect(badActions).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);

      await page.getByRole('button', { name: 'More console options' }).click();
      await expect(
        page.getByRole('menu').getByRole('menuitem', { name: 'Inbox' }),
      ).toBeVisible();
      expect(browserErrors).toEqual([]);
    });
  }

  test('keeps a route home in utility-less mobile shells @mobile-deep', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/missing-console-route');

    const header = page.locator(
      '.console-header[data-current="deck"]:not([data-streaming-fallback])',
    );
    await expectMobileBridgeHeader(header);
    await expect(
      header.getByRole('heading', { name: 'Not found' }),
    ).toBeVisible();
    await expect(header.getByRole('link', { name: 'Bridge' })).toBeVisible();
  });
});

test.describe('responsive moved run sections', () => {
  for (const viewport of [
    { width: 320, height: 720 },
    { width: 390, height: 844 },
  ]) {
    test(`keeps finished runs and claimed work usable at ${viewport.width}px @mobile-deep`, async ({
      page,
    }) => {
      const browserErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') browserErrors.push(message.text());
      });
      page.on('pageerror', (error) => browserErrors.push(error.message));
      await page.setViewportSize(viewport);

      // Sessions' finished runs keep the phone history disclosure.
      await page.goto('/sessions');
      const outcomes = page
        .getByTestId('finished-runs')
        .getByTestId('recent-outcomes');
      const outcomesDisclosure = outcomes.getByTestId(
        'recent-outcomes-disclosure',
      );
      await expect(
        outcomes.locator('[data-testid="finished-run-row"]:visible'),
      ).toHaveCount(5);
      const olderOutcomes = outcomes.getByRole('button', {
        name: /Show \d+ older outcomes/,
      });
      await expect(olderOutcomes).toBeVisible();
      await olderOutcomes.click();
      await expect(outcomesDisclosure).toHaveAttribute('data-expanded', 'true');
      expect(
        await outcomes
          .locator('[data-testid="finished-run-row"]:visible')
          .count(),
      ).toBeGreaterThan(5);
      await outcomes
        .getByRole('button', { name: 'Show fewer outcomes' })
        .click();
      await expect(
        outcomes.locator('[data-testid="finished-run-row"]:visible'),
      ).toHaveCount(5);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);

      // Work's Claimed, idle section spans the column with touch-sized
      // controls, below the Work list.
      await page.goto('/work');
      const claimed = page.getByTestId('work-claimed-idle');
      await expect(claimed.getByTestId('claimed-idle-section')).toBeVisible();
      const [claimedBounds, listBounds] = await Promise.all([
        claimed.boundingBox(),
        page.locator('.console-workspace__list').boundingBox(),
      ]);
      expect(claimedBounds?.width ?? 0).toBeGreaterThanOrEqual(
        (listBounds?.width ?? 0) - 10,
      );
      expect(claimedBounds?.y ?? 0).toBeGreaterThan(listBounds?.y ?? 0);
      const badControls = await claimed
        .locator('a:visible, button:visible')
        .evaluateAll((elements) =>
          elements
            .map((element) => {
              const box = element.getBoundingClientRect();
              return {
                label:
                  element.getAttribute('aria-label') ??
                  element.textContent?.trim() ??
                  element.tagName,
                width: box.width,
                height: box.height,
                left: box.left,
                right: box.right,
              };
            })
            .filter(
              ({ width, height, left, right }) =>
                width < 44 ||
                height < 44 ||
                left < -0.5 ||
                right > window.innerWidth + 0.5,
            ),
        );
      expect(badControls).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      expect(browserErrors).toEqual([]);
    });
  }
});

test.describe('responsive agent operations', () => {
  for (const viewport of [
    { width: 320, height: 720 },
    { width: 390, height: 844 },
  ]) {
    test(`keeps the populated Agents page usable at ${viewport.width}px @agents-mobile`, async ({
      page,
    }) => {
      const browserErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') browserErrors.push(message.text());
      });
      page.on('pageerror', (error) => browserErrors.push(error.message));

      await page.setViewportSize(viewport);
      await page.goto('/agents');

      const workspace = page.getByRole('region', {
        name: 'Agent operations',
      });
      await expect(workspace).toBeVisible();
      await expect(workspace.getByTestId('fleet-snapshot-bar')).toBeVisible();
      await expect(
        workspace.getByTestId('active-agents-section'),
      ).toBeVisible();
      await expect(workspace.getByTestId('claimed-idle-section')).toBeVisible();
      await expect(workspace.getByTestId('recent-outcomes')).toBeVisible();

      const outcomes = workspace.getByTestId('recent-outcomes');
      const outcomesDisclosure = outcomes.getByTestId(
        'recent-outcomes-disclosure',
      );
      await expect(
        outcomes.locator('[data-testid="finished-run-row"]:visible'),
      ).toHaveCount(5);
      const olderOutcomes = outcomes.getByRole('button', {
        name: /Show \d+ older outcomes/,
      });
      await expect(olderOutcomes).toBeVisible();
      await olderOutcomes.click();
      await expect(outcomesDisclosure).toHaveAttribute('data-expanded', 'true');
      expect(
        await outcomes
          .locator('[data-testid="finished-run-row"]:visible')
          .count(),
      ).toBeGreaterThan(5);
      await outcomes
        .getByRole('button', { name: 'Show fewer outcomes' })
        .click();
      await expect(
        outcomes.locator('[data-testid="finished-run-row"]:visible'),
      ).toHaveCount(5);

      const operations = workspace.locator('.agents-workspace__operations');
      await expect(operations).toHaveCSS('display', 'block');
      // design/fleet-console.html #agents order: dispatches, then
      // completions; claimed-but-idle work follows.
      const sections = [
        workspace.getByTestId('fleet-snapshot-bar'),
        workspace.getByTestId('active-agents-section'),
        workspace.getByTestId('recent-outcomes'),
        workspace.getByTestId('claimed-idle-section'),
      ];
      const sectionBounds = await Promise.all(
        sections.map(async (section) => section.boundingBox()),
      );
      const workspaceBounds = await workspace.boundingBox();
      expect(workspaceBounds).not.toBeNull();
      expect(
        sectionBounds.every(
          (bounds) =>
            (bounds?.width ?? 0) >= (workspaceBounds?.width ?? 0) - 10,
        ),
      ).toBe(true);
      const sectionTops = sectionBounds.map((bounds) => bounds?.y ?? -1);
      expect(sectionTops).toEqual([...sectionTops].sort((a, b) => a - b));

      const badControls = await page
        .locator(
          '.console-header[data-current="agents"] a:visible, .console-header[data-current="agents"] button:visible, .agents-workspace a:visible, .agents-workspace button:visible',
        )
        .evaluateAll((elements) =>
          elements
            .map((element) => {
              const box = element.getBoundingClientRect();
              return {
                label:
                  element.getAttribute('aria-label') ??
                  element.textContent?.trim() ??
                  element.tagName,
                width: box.width,
                height: box.height,
                left: box.left,
                right: box.right,
              };
            })
            .filter(
              ({ width, height, left, right }) =>
                width < 44 ||
                height < 44 ||
                left < -0.5 ||
                right > window.innerWidth + 0.5,
            ),
        );
      expect(badControls).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      expect(browserErrors).toEqual([]);

      await page.getByRole('button', { name: 'More console options' }).click();
      await expect(
        page.getByRole('menu').getByRole('menuitem', { name: 'Sessions' }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
    });
  }

  test('stacks populated agent panels full width on tablet @agents-mobile', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/agents');

    // design/fleet-console.html stacks the panels: dispatches above
    // completions and claimed work, each the workspace's full width.
    const workspace = page.getByRole('region', { name: 'Agent operations' });
    const operations = workspace.locator('.agents-workspace__operations');
    await expect(operations).toHaveCSS('display', 'block');
    const primary = await workspace
      .locator('.agents-workspace__primary')
      .boundingBox();
    const secondary = await workspace
      .locator('.agents-workspace__secondary')
      .boundingBox();
    expect(primary?.width).toBeGreaterThan(600);
    expect(secondary?.width).toBe(primary?.width);
    expect(primary?.y ?? 0).toBeLessThan(secondary?.y ?? 0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
});

test.describe('populated phone flows', () => {
  test('keeps the Inbox list and detail usable at narrow-phone width', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/inbox');

    const workspace = page.getByRole('region', { name: 'Decision Inbox' });
    await expect(workspace).toBeVisible();
    await expect(
      workspace.getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`),
    ).toBeVisible();
    const rows = workspace.getByTestId('decision-rows');
    // A swipe over the list must move the page, rather than consume it in
    // a second viewport below the header and filter bands.
    await expect(rows).toHaveCSS('overflow-y', 'visible');
    expect(
      await rows.evaluate(
        (element) => element.scrollHeight <= element.clientHeight,
      ),
    ).toBe(true);
    await rows.hover();
    await page.mouse.wheel(0, 500);
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await workspace
      .getByTestId(`queue-row-${E2E_ITEM_NUMBERS.reviewRequested}`)
      .getByRole('link')
      .click();
    const detail = workspace.getByTestId('decision-detail');
    await expect(detail).toBeVisible();
    await expect(detail).toHaveCSS('overflow-y', 'visible');
    await expect(workspace.getByTestId('item-summary-identity')).toBeHidden();
    // Start a selected detail at its command bar after leaving a scrolled list.
    const back = workspace.getByRole('link', { name: 'Back to Inbox list' });
    await expect(back).toBeInViewport();
    // Force the long-comment case without changing shared seed data. The real
    // layout must grow around it, so both its end and Back remain reachable.
    await detail.evaluate((element) => {
      const longComment = document.createElement('p');
      longComment.textContent = 'A long decision comment. '.repeat(300);
      element.append(longComment);
    });
    expect(
      await detail.evaluate(
        (element) => element.scrollHeight <= element.clientHeight,
      ),
    ).toBe(true);
    await detail.hover();
    await page.mouse.wheel(0, 700);
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(500);
    await expect(back).toBeInViewport();
    await back.click();
    await expect(workspace.getByTestId('decision-list')).toBeVisible();
  });
});
