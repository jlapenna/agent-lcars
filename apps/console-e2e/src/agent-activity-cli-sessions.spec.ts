import { expect, test } from '@playwright/test';

import {
  E2E_CLI_SESSION_IDS,
  E2E_FIXTURE_PR_NUMBER,
  useCliSessionFixtures,
} from './seed';
import { cliSessionRow, useE2eAdminBeforeEach } from './util/e2e-test-utils';

useE2eAdminBeforeEach();
useCliSessionFixtures();

// @smoke keeps this focused flow selectable through the hermetic E2E_GREP
// boundary when a quick local confirmation is more useful than the full suite.
test.describe('Agent Activity panel CLI sessions @smoke', () => {
  test('renders active sessions with direct actions and leaves history to Sessions', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.getByText('CLI sessions', { exact: true })).toBeVisible();

    const liveRow = cliSessionRow(page, E2E_CLI_SESSION_IDS.live);
    await expect(liveRow.getByTestId('cli-session-liveness')).toHaveText(
      'live',
    );
    await expect(liveRow).not.toContainText('e2e-fixture-host-1');
    await expect(liveRow).not.toContainText('agent-lcars-e2e-fixture');
    // Bridge rows carry only identity, status, and the action that advances
    // the operator; detailed evidence remains on the session route.
    await expect(liveRow).not.toContainText('claude-sonnet-5');
    await expect(liveRow).not.toContainText('12 turns');
    await expect(liveRow).not.toContainText('12.2k tokens');
    await expect(
      liveRow.getByRole('link', { name: 'Open session' }),
    ).toBeVisible();
    await expect(
      liveRow.getByRole('link', { name: `PR #${E2E_FIXTURE_PR_NUMBER} ↗` }),
    ).toHaveCount(0);

    const idleRow = cliSessionRow(page, E2E_CLI_SESSION_IDS.idle);
    await expect(idleRow.getByTestId('cli-session-liveness')).toHaveText(
      'idle',
    );
    await expect(idleRow).not.toContainText('e2e-fixture-host-2');
    await expect(idleRow).not.toContainText('claude-opus-4-8');
    await expect(idleRow).not.toContainText('3 turns');
    // Session branches are not GitHub queue-discovery input, so no "PR #"
    // link renders without a recorded deliverable.
    await expect(idleRow.getByRole('link', { name: /PR #/ })).toHaveCount(0);
    await expect(
      idleRow.getByRole('link', { name: 'Open session' }),
    ).toBeVisible();

    // Finished sessions are history, not Bridge activity, so they are not
    // rendered in a disclosure at all.
    const endedRow = cliSessionRow(page, E2E_CLI_SESSION_IDS.ended);
    const staleRow = cliSessionRow(page, E2E_CLI_SESSION_IDS.stale);
    await expect(endedRow).toHaveCount(0);
    await expect(staleRow).toHaveCount(0);
    await expect(page.getByTestId('recent-sessions')).toHaveCount(0);

    await expect(page.getByTestId('cli-session-liveness')).toHaveText([
      'live',
      'idle',
    ]);
  });
});

test.describe('Bridge destination summaries @smoke', () => {
  test('count and link every other destination', async ({ page }) => {
    await page.goto('/');
    const header = page.locator(
      '.console-header:not([data-streaming-fallback])',
    );
    await expect(header).toHaveCount(1);
    await expect(header.getByRole('link', { name: 'Agents' })).toHaveAttribute(
      'href',
      '/agents',
    );
    const summaries = page.getByRole('region', {
      name: 'Destination summaries',
    });
    const agentsSummary = summaries.getByRole('link', { name: /^Agents/ });
    await expect(agentsSummary).toHaveAttribute('href', '/agents');
    await expect(agentsSummary).toContainText('Agents working');
    await expect(
      summaries.getByRole('link', { name: /^Shuttlebay/ }),
    ).toHaveAttribute('href', '/shuttlebay');
    await expect(
      summaries.getByRole('link', { name: /^Inbox/ }),
    ).toHaveAttribute('href', '/inbox');
    const sessionsSummary = summaries.getByRole('link', { name: /^Sessions/ });
    // The 24-hour count opens the 24-hour list.
    await expect(sessionsSummary).toHaveAttribute(
      'href',
      '/sessions?window=24h',
    );
    await expect(sessionsSummary).toContainText('Runs finished · 24h');
    const workSummary = summaries.getByRole('link', { name: /^Work/ });
    await expect(workSummary).toHaveAttribute('href', '/work?view=items');
    await expect(workSummary).toContainText('Admitted queue');
    // Work's sub-pages and the review budget each have their own summary.
    for (const [name, href] of [
      [/^Schedules/, '/work/schedules'],
      [/^Jobs/, '/work/jobs'],
      [/^Issue sources/, '/work/issues'],
      [/^Reviews/, '/settings'],
    ] as const) {
      await expect(summaries.getByRole('link', { name })).toHaveAttribute(
        'href',
        href,
      );
    }

    const dispatches = page.getByTestId('current-work');
    await expect(
      dispatches.getByRole('heading', { name: 'Active dispatches' }),
    ).toBeVisible();
    await expect(
      dispatches.getByRole('link', { name: /View schedules/ }),
    ).toHaveAttribute('href', '/work/schedules');
    await expect(
      dispatches.getByRole('link', { name: /Run outcomes/ }),
    ).toHaveAttribute('href', '/sessions');
    await expect(
      dispatches.getByRole('link', { name: /Event-driven work/ }),
    ).toHaveAttribute('href', '/work?activity=events');
    // Finished runs, stopped work, decisions and the runner fleet each live
    // on their own destination, not as Bridge rows.
    await expect(page.getByTestId('finished-run-row')).toHaveCount(0);
    await expect(page.getByTestId('parked-work-panel')).toHaveCount(0);
    await expect(page.getByTestId('runner-fleet-panel')).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'Decision inbox', exact: true }),
    ).toHaveCount(0);
  });

  test('shows each agent’s state, live runs and CLI sessions on Agents', async ({
    page,
  }) => {
    await page.goto('/agents');
    await expect(
      page.locator(
        '.console-header[data-current="agents"]:not([data-streaming-fallback])',
      ),
    ).toHaveCount(1);
    const states = page.getByTestId('agent-state-panel');
    for (const agent of ['claude', 'codex', 'opencode', 'agy', 'pi']) {
      await expect(states.getByTestId(`agent-state-${agent}`)).toBeVisible();
    }
    await expect(states.getByTestId('agent-state-claude')).toHaveAttribute(
      'data-state',
      'working',
    );
    await expect(states.getByTestId('agent-state-claude')).toContainText(
      'session',
    );
    await expect(
      cliSessionRow(page, E2E_CLI_SESSION_IDS.live).getByTestId(
        'cli-session-liveness',
      ),
    ).toHaveText('live');
    // The state table and the panels below it share one left edge.
    const stateX = (await states.boundingBox())?.x;
    const dispatchX = (await page.getByTestId('current-work').boundingBox())?.x;
    expect(stateX).toBeDefined();
    expect(Math.abs((stateX ?? 0) - (dispatchX ?? -99))).toBeLessThanOrEqual(1);

    await page.goto('/agents?agent=codex');
    await expect(page.getByTestId('agent-state-codex')).toBeVisible();
    await expect(page.getByTestId('agent-state-claude')).toHaveCount(0);
  });

  test('sends a saved Bridge stopped-work link to Work with its scope', async ({
    page,
  }) => {
    await page.goto(
      '/?repo=supersprinklesracing%2Fsprinkles&q=flaky&sel=parked%3Awork%3A01MISSING',
    );
    await expect(page).toHaveURL(
      '/work?repo=supersprinklesracing%2Fsprinkles&q=flaky&sel=parked%3Awork%3A01MISSING',
    );
  });

  test('keeps a saved Bridge run preview whose link carried a stopped page', async ({
    page,
  }) => {
    // The old Bridge put its stopped-work cursor on every row link.
    await page.goto('/?sel=run%3Aabc&stoppedCursor=c');
    await expect(page).toHaveURL(/^[^?]*\/\?sel=run%3Aabc&stoppedCursor=c$/);
    await expect(
      page.locator(
        '.console-header[data-current="deck"]:not([data-streaming-fallback])',
      ),
    ).toHaveCount(1);
  });

  test('keeps the Sessions repository scope on the rail', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/sessions?repo=supersprinklesracing%2Fsprinkles');
    const rail = page.getByRole('navigation', { name: 'Console sections' });
    for (const [destination, path] of [
      ['inbox', '/inbox'],
      ['work', '/work'],
    ]) {
      await expect(
        rail.locator(`a[data-destination="${destination}"]`),
      ).toHaveAttribute(
        'href',
        `${path}?repo=supersprinklesracing%2Fsprinkles`,
      );
    }
  });

  test('keeps the repository scope on the rail and the Shuttlebay summary', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/?repo=supersprinklesracing%2Fsprinkles&agent=claude');
    const rail = page.getByRole('navigation', { name: 'Console sections' });
    await expect(rail.getByRole('link', { name: 'Developer' })).toHaveAttribute(
      'href',
      '/work?repo=supersprinklesracing%2Fsprinkles',
    );
    await page.getByRole('button', { name: 'More console options' }).click();
    await expect(
      page.getByRole('menuitem', { name: 'Sessions' }),
    ).toHaveAttribute(
      'href',
      '/sessions?repo=supersprinklesracing%2Fsprinkles',
    );
    // Costs filters by repository too; Shuttlebay's rail link is fleet-wide.
    await expect(rail.locator('a[data-destination="costs"]')).toHaveAttribute(
      'href',
      '/costs?repo=supersprinklesracing%2Fsprinkles',
    );
    await expect(
      rail.locator('a[data-destination="shuttlebay"]'),
    ).toHaveAttribute('href', '/shuttlebay');
    await expect(page.getByTestId('readout-shuttlebay')).toHaveAttribute(
      'href',
      '/shuttlebay?repo=supersprinklesracing%2Fsprinkles&agent=claude',
    );
  });

  test('keeps Find on the way from Sessions to Costs', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/sessions?q=4145');
    await page.getByRole('button', { name: 'More console options' }).click();
    await expect(page.getByRole('menuitem', { name: 'Costs' })).toHaveAttribute(
      'href',
      '/costs?q=4145',
    );
  });
});
