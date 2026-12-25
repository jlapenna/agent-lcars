import { type APIRequestContext, expect, test } from '@playwright/test';

import { E2E_CLI_SESSION_IDS, resetCliSessions } from './seed';
import { useE2eAdminBeforeEach } from './util/e2e-test-utils';
import { NATIVE_WORK_ID, workAdminHeaders } from './util/native-work';

const SESSION = E2E_CLI_SESSION_IDS.idle;
const SESSION_TITLE = 'E2E fixture: idle CLI session';
const ANCHOR = { kind: 'work', id: NATIVE_WORK_ID };

useE2eAdminBeforeEach();

// The native item is parked: no run is working it.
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

/** What `lcars work handoff` and `lcars work takeover` send. */
const record = (
  request: APIRequestContext,
  baseURL: string | undefined,
  data: Record<string, unknown>,
) =>
  request.put('/api/work/v1/handoffs', {
    headers: workAdminHeaders(baseURL),
    data: { anchor: ANCHOR, sessionId: SESSION, ...data },
  });

test.describe('local and fleet handoff', () => {
  test('offers the takeover command, then shows who took the item over, on a phone', async ({
    page,
    request,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 412, height: 915 });
    await page.goto(`/work/${NATIVE_WORK_ID}`);
    const handoff = page.getByTestId('item-handoff');
    await expect(handoff.getByTestId('item-handoff-takeover')).toContainText(
      `lcars work takeover ${NATIVE_WORK_ID}`,
    );
    await expect(handoff.getByTestId('item-handoff-record')).toHaveCount(0);

    const taken = await record(request, baseURL, { to: 'session' });
    expect(taken.status()).toBe(200);
    // The fixture session reports no repository, so the answer names it and
    // leaves its host and title out; the admin page below shows both.
    const answer = (await taken.json()).handoff;
    expect(answer).toMatchObject({
      to: 'session',
      sessionId: SESSION,
      agent: 'claude-code',
      standing: true,
    });
    expect(answer.host).toBeUndefined();
    expect(answer.title).toBeUndefined();

    await page.reload();
    const line = handoff.getByTestId('item-handoff-record');
    await expect(line).toContainText(`Taken over by ${SESSION_TITLE}`);
    await expect(line).toContainText('on e2e-fixture-host-2');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await line.getByRole('link', { name: SESSION_TITLE }).click();
    await expect(page).toHaveURL(`/sessions/${SESSION}`);
    const listed = page.getByTestId('session-handoffs');
    await expect(listed).toContainText(`Took over ${NATIVE_WORK_ID}`);
    await expect(
      listed.getByRole('link', { name: NATIVE_WORK_ID }),
    ).toHaveAttribute('href', `/work/${NATIVE_WORK_ID}`);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });

  test('shows work handed to the fleet, and nothing once the record is released', async ({
    page,
    request,
    baseURL,
  }) => {
    const given = await record(request, baseURL, {
      to: 'fleet',
      branch: 'fix/e2e-handoff',
      sha: 'a'.repeat(40),
    });
    expect(given.status()).toBe(200);

    await page.goto(`/work/${NATIVE_WORK_ID}`);
    await expect(page.getByTestId('item-handoff-record')).toContainText(
      `Handed to the fleet by ${SESSION_TITLE}`,
    );
    await page.goto(`/sessions/${SESSION}`);
    await expect(page.getByTestId('session-handoffs')).toContainText(
      `Handed to the fleet: ${NATIVE_WORK_ID} · branch fix/e2e-handoff`,
    );

    const released = await request.post('/api/work/v1/handoffs/release', {
      headers: workAdminHeaders(baseURL),
      data: { anchor: ANCHOR },
    });
    expect(await released.json()).toEqual({ released: true });
    await page.reload();
    await expect(page.getByTestId('session-handoffs')).toHaveCount(0);
    await page.goto(`/work/${NATIVE_WORK_ID}`);
    await expect(page.getByTestId('item-handoff-record')).toHaveCount(0);
  });

  test('refuses a session that has ended and an item Console never admitted', async ({
    request,
    baseURL,
  }) => {
    const ended = await record(request, baseURL, {
      to: 'session',
      sessionId: E2E_CLI_SESSION_IDS.ended,
    });
    expect(ended.status()).toBe(400);
    const unknown = await record(request, baseURL, {
      to: 'fleet',
      anchor: { kind: 'work', id: '01JZ8Q5T7W3N4R6V8X0A2C4E6G' },
    });
    expect(unknown.status()).toBe(404);
  });
});
