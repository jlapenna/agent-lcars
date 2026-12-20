import { expect, type Page, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { E2E_ADMIN_HEADERS } from './util/e2e-test-utils';

/**
 * Client-side rail navigation keeps the live frame and swaps the page once.
 *
 * Asserts the deterministic part: no navigation replaces the rail or commits
 * a page skeleton (a committed fallback also delays the content behind
 * React's 300 ms reveal throttle). Timing is printed, never asserted: one
 * `NAVPERF {...}` JSON line with the median and p90 click-to-ready time.
 * `E2E_GREP=@navperf tools/e2e-local.sh` runs five measured rounds instead
 * of one.
 *
 * Ready = the URL reached the destination, the active pill is the target,
 * and no streaming fallback or loading status remains on screen.
 */
const LOOP = ['Work', 'Inbox', 'Sessions', 'Agents', 'Costs', 'Bridge'];
const ROUNDS = process.env['E2E_GREP']?.includes('navperf') ? 5 : 1;
// CI runs 10 navigations, normally under 1 s each, inside the default 90 s
// ceiling. Only the measured run (5 rounds, 30 navigations) needs more.
const MEASURE_TIMEOUT_MS = ROUNDS > 1 ? 180_000 : 90_000;
const PATHS: Record<string, string> = {
  Bridge: '/',
  Inbox: '/inbox',
  Agents: '/agents',
  Work: '/work',
  Sessions: '/sessions',
  Costs: '/costs',
};

usePopulatedFixtures();

async function waitReady(page: Page, label: string) {
  const path = PATHS[label];
  await page.waitForFunction(
    ({ path, label }) => {
      if (location.pathname !== path) return false;
      const active = document.querySelector(
        'nav[aria-label="Console sections"] [aria-current="page"]',
      );
      if (!active || !active.textContent?.includes(label)) return false;
      if (document.querySelector('[data-streaming-fallback]')) return false;
      if (document.querySelector('[role="status"][aria-label="Loading"]'))
        return false;
      return true;
    },
    { path, label },
    { polling: 'raf', timeout: 30_000 },
  );
}

/**
 * Holds every RSC request for `path` (prefetches included) until the test
 * releases it, so a navigation stays pending for exactly as long as the test
 * needs. Register it before the first page load: a prefetch that already
 * completed would let the navigation skip the hold.
 */
async function holdRsc(page: Page, path: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().headers()['rsc']) await released;
      await route.continue();
    },
  );
  return release;
}

test('@navperf rail navigation keeps the frame and skips skeletons', async ({
  page,
}) => {
  test.setTimeout(MEASURE_TIMEOUT_MS);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  await page.goto('/');
  await waitReady(page, 'Bridge');
  // Warm every route once so the measurement is steady-state navigation,
  // not first-compile or cold-cache cost.
  for (const label of LOOP) {
    await page
      .getByRole('navigation', { name: 'Console sections' })
      .first()
      .getByRole('link', { name: label, exact: false })
      .first()
      .click();
    await waitReady(page, label);
  }

  await page.evaluate(() => {
    // A page fallback shell or a section loader: either is a skeleton.
    const SKELETON =
      '[data-streaming-fallback], [role="status"][aria-label="Loading"]';
    const w = window as unknown as { __skeletons?: number };
    w.__skeletons = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof Element &&
            (node.matches(SKELETON) || node.querySelector(SKELETON))
          ) {
            w.__skeletons = (w.__skeletons ?? 0) + 1;
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });

  const samples: number[] = [];
  const perRoute: Record<string, number[]> = {};
  let chromeRemounts = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (const label of LOOP) {
      await page.evaluate(() => {
        const w = window as unknown as { __railHome?: Element | null };
        w.__railHome = document.querySelector('[data-testid="rail-home"]');
      });
      const link = page
        .getByRole('navigation', { name: 'Console sections' })
        .first()
        .getByRole('link', { name: label, exact: false })
        .first();
      await link.waitFor();
      const start = await page.evaluate(() => performance.now());
      await link.click();
      await waitReady(page, label);
      const end = await page.evaluate(() => performance.now());
      samples.push(end - start);
      (perRoute[label] ??= []).push(end - start);
      const kept = await page.evaluate(() => {
        const w = window as unknown as { __railHome?: Element | null };
        return Boolean(w.__railHome && w.__railHome.isConnected);
      });
      chromeRemounts += Number(!kept);
    }
  }
  const skeletons = await page.evaluate(
    () => (window as unknown as { __skeletons?: number }).__skeletons ?? 0,
  );
  samples.sort((a, b) => a - b);
  const pct = (p: number) =>
    samples[Math.min(samples.length - 1, Math.floor(p * samples.length))];
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  console.log(
    `NAVPERF ${JSON.stringify({
      median: Math.round(pct(0.5)),
      p90: Math.round(pct(0.9)),
      mean: Math.round(mean),
      n: samples.length,
      chromeRemounts,
      skeletons,
      perRoute: Object.fromEntries(
        Object.entries(perRoute).map(([k, v]) => [
          k,
          Math.round([...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]),
        ]),
      ),
    })}`,
  );
  expect(chromeRemounts).toBe(0);
  expect(skeletons).toBe(0);
});

/**
 * A hard load streams each page's content in exactly once. If hydration
 * client-renders a boundary whose streamed HTML is still pending, the same
 * panel is briefly live and also parked in React's hidden `S:` segment, which
 * breaks every strict locator on the page. CPU throttling widens that window.
 */
test('@navperf hard loads never show streamed content twice', async ({
  page,
}) => {
  // 12 throttled hard loads take about 2 s each, well inside the default
  // 90 s ceiling.
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  await page.addInitScript(() => {
    const w = window as unknown as { __doubled: string[] };
    w.__doubled = [];
    const headings = (root: ParentNode) =>
      [...root.querySelectorAll('h1, h2')].map((h) => h.textContent ?? '');
    new MutationObserver(() => {
      for (const segment of document.querySelectorAll(
        'div[hidden][id^="S:"]',
      )) {
        const live = new Set(
          [...document.querySelectorAll('h1, h2')]
            // A page fallback repeats the title by design; only real
            // content counts.
            .filter(
              (h) =>
                !h.closest('div[hidden]') &&
                !h.closest('[data-streaming-fallback]'),
            )
            .map((h) => h.textContent ?? ''),
        );
        for (const text of headings(segment)) {
          if (text && live.has(text)) w.__doubled.push(`${segment.id}:${text}`);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const doubled: string[] = [];
  for (const label of LOOP) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.goto(PATHS[label]);
      await waitReady(page, label);
      doubled.push(
        ...(await page.evaluate(
          () => (window as unknown as { __doubled: string[] }).__doubled,
        )),
      );
    }
  }
  expect([...new Set(doubled)]).toEqual([]);
});

/**
 * Without a skeleton, a slow client navigation keeps the old page on screen,
 * so the clicked pill carries the wait. Holding the RSC response keeps the
 * navigation pending until the signal is seen; the destination clears it.
 */
test('@navperf the clicked pill signals a slow navigation', async ({
  page,
}) => {
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  const release = await holdRsc(page, '/costs');
  await page.goto('/');
  await waitReady(page, 'Bridge');
  const pill = page
    .getByRole('navigation', { name: 'Console sections' })
    .first()
    .getByRole('link', { name: 'Costs', exact: false })
    .first();
  const background = () =>
    pill.evaluate((el) => getComputedStyle(el).backgroundColor);
  const resting = await background();
  await pill.click();
  await expect(pill.locator('.lcars-nav-pending')).toHaveCount(1);
  await expect(
    page.getByRole('progressbar', { name: 'Loading page' }),
  ).toBeVisible();
  // The suite emulates reduced motion, which holds the pill lit instead of
  // flashing it; either way it leaves its resting signal.
  await expect.poll(background).not.toBe(resting);
  release();
  await waitReady(page, 'Costs');
  await expect(page.locator('.lcars-nav-pending')).toHaveCount(0);
  await expect(
    page.getByRole('progressbar', { name: 'Loading page' }),
  ).toHaveCount(0);
});

test('@navperf Bridge summaries wrap and signal a slow navigation on phones', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  const release = await holdRsc(page, '/sessions');
  await page.goto('/');
  const summaries = page.getByRole('region', { name: 'Destination summaries' });
  const sessions = summaries.getByRole('link', { name: /^Sessions/ });
  await expect(sessions).toBeVisible();

  await expect(
    summaries.getByRole('link', { name: /^Agents/ }),
  ).toHaveAttribute('href', '/agents');
  const details = summaries.locator('.lcars-readout__detail');
  await expect(details).toHaveCount(7);
  // Jobs is a Work sub-page; its summary opens it there.
  await expect(summaries.getByRole('link', { name: /^Jobs/ })).toHaveAttribute(
    'href',
    '/work/jobs',
  );
  await expect(summaries.getByRole('link', { name: /^Costs/ })).toHaveAttribute(
    'href',
    '/costs',
  );
  expect(
    await details.evaluateAll((elements) =>
      elements
        .filter((element) => element.scrollWidth > element.clientWidth)
        .map((element) => element.textContent),
    ),
  ).toEqual([]);

  const cells = await summaries.locator('.lcars-readout').evaluateAll((nodes) =>
    nodes.map((node) => {
      const style = getComputedStyle(node);
      const value = node.querySelector('.lcars-readout__value');
      return {
        left: Math.round(node.getBoundingClientRect().left),
        top: Math.round(node.getBoundingClientRect().top),
        borderLeftColor: style.borderLeftColor,
        paddingLeft: style.paddingLeft,
        valueFontSize: value ? getComputedStyle(value).fontSize : null,
      };
    }),
  );
  expect(cells).toHaveLength(7);
  // Two columns at 390px: three full rows, then the seventh summary starting
  // a fourth row in the leading column.
  for (const start of [0, 2, 4]) {
    const left = cells[start]!;
    const right = cells[start + 1]!;
    expect(left.top).toBe(right.top);
    expect(left.left).toBe(cells[0]!.left);
    expect(right.left).toBe(cells[1]!.left);
    expect(left.paddingLeft).toBe(cells[0]!.paddingLeft);
    expect(left.borderLeftColor).toBe('rgba(0, 0, 0, 0)');
    expect(right.borderLeftColor).not.toBe('rgba(0, 0, 0, 0)');
  }
  expect(cells[2]!.top).toBeGreaterThan(cells[0]!.top);
  expect(cells[4]!.top).toBeGreaterThan(cells[2]!.top);
  expect(cells[6]!.left).toBe(cells[0]!.left);
  expect(cells[6]!.borderLeftColor).toBe('rgba(0, 0, 0, 0)');
  expect(cells[6]!.top).toBeGreaterThan(cells[4]!.top);
  expect(new Set(cells.map((cell) => cell.valueFontSize)).size).toBe(1);

  const label = sessions.locator('.lcars-readout__label');
  const background = () =>
    label.evaluate((element) => getComputedStyle(element).backgroundColor);
  const resting = await background();
  await sessions.click();
  await expect(sessions.locator('.lcars-nav-pending')).toHaveCount(1);
  await expect(summaries.locator('.lcars-nav-pending')).toHaveCount(1);
  await expect.poll(background).not.toBe(resting);
  release();
  // The summary counts 24 hours and opens that window.
  await page.waitForURL('/sessions?window=24h');
  await expect(
    page.getByRole('heading', { name: 'Session Archive', level: 1 }),
  ).toBeVisible();
  await expect(page.locator('.lcars-nav-pending')).toHaveCount(0);
});

test('@navperf the phone menu trigger signals a slow navigation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  const release = await holdRsc(page, '/costs');
  await page.goto('/');
  const trigger = page
    .getByRole('button', { name: 'More console options' })
    .first();
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Costs' }).click();
  await expect(trigger).toHaveAttribute('data-loading', 'true');
  release();
  await expect(page).toHaveURL(/\/costs/);
  await expect(
    page.getByRole('button', { name: 'More console options' }).first(),
  ).not.toHaveAttribute('data-loading', 'true');
});

test.describe('Bridge summary pending cue with motion allowed', () => {
  test.use({ contextOptions: { reducedMotion: 'no-preference' } });

  test('@navperf tapping a Bridge summary holds a steady heading highlight without flickering or viewport prefetch storms', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
    const prefetches: string[] = [];
    page.on('request', (request) => {
      if (request.headers()['next-router-prefetch']) {
        prefetches.push(new URL(request.url()).pathname);
      }
    });
    const release = await holdRsc(page, '/sessions');
    await page.goto('/');
    const summaries = page.getByRole('region', {
      name: 'Destination summaries',
    });
    const sessions = summaries.getByRole('link', { name: /^Sessions/ });
    await expect(sessions).toBeVisible();
    // Give IntersectionObserver two paint frames to settle: no Bridge link
    // should prefetch destinations or row details merely by entering view.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(prefetches).toEqual([]);

    const label = sessions.locator('.lcars-readout__label');
    const styleOf = () =>
      label.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          animationName: style.animationName,
          backgroundColor: style.backgroundColor,
          color: style.color,
        };
      });
    const resting = await styleOf();

    await sessions.click();
    await expect(sessions.locator('.lcars-nav-pending')).toHaveCount(1);
    await expect
      .poll(async () => (await styleOf()).backgroundColor)
      .not.toBe(resting.backgroundColor);

    // Let the one-shot transition finish, then sample every animation frame
    // across a window longer than the old 720 ms flash period to prove the
    // heading colours stay constant rather than flickering.
    const observed = await label.evaluate(async (element) => {
      await Promise.all(
        element
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished.catch(() => undefined)),
      );
      const states = new Set<string>();
      const start = performance.now();
      await new Promise<void>((resolve) => {
        const sample = () => {
          const style = getComputedStyle(element);
          states.add(
            JSON.stringify({
              animationName: style.animationName,
              backgroundColor: style.backgroundColor,
              color: style.color,
            }),
          );
          if (performance.now() - start >= 850) {
            resolve();
            return;
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      return [...states].map(
        (entry) =>
          JSON.parse(entry) as {
            animationName: string;
            backgroundColor: string;
            color: string;
          },
      );
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]?.animationName).toBe('none');
    expect(observed[0]?.backgroundColor).not.toBe(resting.backgroundColor);

    release();
    // The summary counts 24 hours and opens that window.
    await page.waitForURL('/sessions?window=24h');
    await expect(
      page.getByRole('heading', { name: 'Session Archive', level: 1 }),
    ).toBeVisible();
    await expect(page.locator('.lcars-nav-pending')).toHaveCount(0);
  });
});
