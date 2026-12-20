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
  test("count and link each destination beside the Bridge's own panels", async ({
    page,
  }) => {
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
    const agentsSummary = summaries.getByRole('link', { name: /Agents/ });
    await expect(agentsSummary).toHaveAttribute('href', '/agents');
    await expect(agentsSummary).toContainText('Live runs');
    await expect(
      summaries.getByRole('link', { name: /Shuttlebay/ }),
    ).toHaveAttribute('href', '/shuttlebay');
    await expect(
      summaries.getByRole('link', { name: /Inbox/ }),
    ).toHaveAttribute('href', '/inbox');
    const sessionsSummary = summaries.getByRole('link', { name: /Sessions/ });
    // The 24-hour count opens the 24-hour list.
    await expect(sessionsSummary).toHaveAttribute(
      'href',
      '/sessions?window=24h',
    );
    await expect(sessionsSummary).toContainText('Runs finished · 24h');
    const workSummary = summaries.getByRole('link', { name: /Work/ });
    await expect(workSummary).toHaveAttribute('href', '/work');
    await expect(workSummary).toContainText('Admitted queue');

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
    // The Bridge draws its decision inbox and runner fleet beside the
    // destinations that also list them.
    await expect(page.getByTestId('decision-inbox-panel')).toBeVisible();
    await expect(page.getByTestId('runner-fleet-panel')).toBeVisible();
  });

  test('opens Agents itself with its query, not a redirect', async ({
    page,
  }) => {
    await page.goto('/agents?repo=supersprinklesracing%2Fsprinkles');
    await expect(page).toHaveURL(
      '/agents?repo=supersprinklesracing%2Fsprinkles',
    );
    await expect(
      page.locator(
        '.console-header[data-current="agents"]:not([data-streaming-fallback])',
      ),
    ).toHaveCount(1);
  });

  test('keeps a saved Bridge stopped-work link on the Bridge', async ({
    page,
  }) => {
    await page.goto(
      '/?repo=supersprinklesracing%2Fsprinkles&q=flaky&sel=parked%3Awork%3A01MISSING',
    );
    await expect(page).toHaveURL(
      '/?repo=supersprinklesracing%2Fsprinkles&q=flaky&sel=parked%3Awork%3A01MISSING',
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
      ['deck', '/'],
      ['inbox', '/inbox'],
      ['agents', '/agents'],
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
    await expect(rail.locator('a[data-destination="work"]')).toHaveAttribute(
      'href',
      '/work?repo=supersprinklesracing%2Fsprinkles',
    );
    await expect(
      rail.locator('a[data-destination="sessions"]'),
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
    const rail = page.getByRole('navigation', { name: 'Console sections' });
    await expect(rail.locator('a[data-destination="costs"]')).toHaveAttribute(
      'href',
      '/costs?q=4145',
    );
  });
});
