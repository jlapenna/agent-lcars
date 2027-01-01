import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type Browser, expect, type Page, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { E2E_ADMIN_HEADERS } from './util/e2e-test-utils';

/**
 * Measurements for the weekly `frontend-performance-quality` job, not a test
 * of any budget. Writes `apps/console-e2e/test-output/frontend-scan.json`.
 * Runs only when asked for by name:
 *
 *   E2E_GREP='@frontend-scan|@navperf' tools/e2e-local.sh
 */
const ROUTES: Record<string, string> = {
  bridge: '/',
  inbox: '/inbox',
  agents: '/agents',
  work: '/work',
  sessions: '/sessions',
  costs: '/costs',
  shuttlebay: '/shuttlebay',
};
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};
const SAMPLES = 3;
/** Long enough for late layout shifts and the first poll after load. */
const SETTLE_MS = 1_500;
const OUTPUT = join(__dirname, '../test-output/frontend-scan.json');

interface Shift {
  value: number;
  atMs: number;
  sources: { element: string; before: number[]; after: number[] }[];
}
interface Observed {
  lcpMs: number;
  lcpElement: string;
  longTasksMs: number[];
  shifts: Shift[];
}

/** Runs in the page before any of its scripts. */
function observe() {
  const labelOf = (node: Node | null | undefined) => {
    const element = node instanceof Element ? node : node?.parentElement;
    if (!element) return '?';
    const classes = [...element.classList].slice(0, 3).join('.');
    return `${element.tagName.toLowerCase()}${classes && `.${classes}`}`;
  };
  const rect = (r: DOMRectReadOnly) =>
    [r.x, r.y, r.width, r.height].map(Math.round);
  const scan: Observed = {
    lcpMs: 0,
    lcpElement: '?',
    longTasksMs: [],
    shifts: [],
  };
  (window as unknown as { __scan: Observed }).__scan = scan;
  const on = (type: string, handle: (entry: PerformanceEntry) => void) =>
    new PerformanceObserver((list) =>
      list.getEntries().forEach(handle),
    ).observe({ type, buffered: true });
  on('largest-contentful-paint', (entry) => {
    scan.lcpMs = entry.startTime;
    scan.lcpElement = labelOf(
      (entry as unknown as { element: Element | null }).element,
    );
  });
  on('longtask', (entry) => scan.longTasksMs.push(entry.duration));
  on('layout-shift', (entry) => {
    const shift = entry as unknown as {
      value: number;
      hadRecentInput: boolean;
      sources: {
        node: Node | null;
        previousRect: DOMRectReadOnly;
        currentRect: DOMRectReadOnly;
      }[];
    };
    if (shift.hadRecentInput) return;
    scan.shifts.push({
      value: shift.value,
      atMs: entry.startTime,
      sources: shift.sources.map((source) => ({
        element: labelOf(source.node),
        before: rect(source.previousRect),
        after: rect(source.currentRect),
      })),
    });
  });
}

async function load(page: Page, path: string) {
  const errors: string[] = [];
  const failed: string[] = [];
  const requests: Record<string, number> = {};
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text().slice(0, 300));
  });
  page.on('pageerror', (error) => errors.push(String(error).slice(0, 300)));
  page.on('response', (response) => {
    const url = new URL(response.url());
    requests[url.pathname] = (requests[url.pathname] ?? 0) + 1;
    if (response.status() >= 400)
      failed.push(`${response.status()} ${url.pathname}`);
  });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  const ready = await page.waitForFunction(
    () =>
      !document.querySelector(
        '[data-streaming-fallback], [role="status"][aria-label="Loading"]',
      ) &&
      (document.querySelector('main')?.textContent?.trim().length ?? 0) > 20 &&
      performance.now(),
    null,
    { polling: 'raf', timeout: 30_000 },
  );
  const readyMs = Number(await ready.jsonValue());
  await page.waitForTimeout(SETTLE_MS);
  const observed = await page.evaluate(() => {
    const resources = performance.getEntriesByType(
      'resource',
    ) as PerformanceResourceTiming[];
    const scripts = resources.filter((entry) =>
      new URL(entry.name).pathname.endsWith('.js'),
    );
    const sum = (key: 'transferSize' | 'encodedBodySize') =>
      scripts.reduce((total, entry) => total + entry[key], 0);
    const [navigation] = performance.getEntriesByType('navigation');
    return {
      ...(window as unknown as { __scan: Observed }).__scan,
      ttfbMs: (navigation as PerformanceNavigationTiming).responseStart,
      jsTransferredBytes: sum('transferSize'),
      jsEncodedBytes: sum('encodedBodySize'),
      // Paths only: query strings are noise here and can carry identifiers.
      waterfall: resources.map((entry) => ({
        path: new URL(entry.name).pathname,
        type: entry.initiatorType,
        startMs: Math.round(entry.startTime),
        durationMs: Math.round(entry.duration),
      })),
      overflowPx:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    };
  });
  return {
    ...observed,
    readyMs,
    errors,
    failed,
    requests: Object.values(requests).reduce((a, b) => a + b, 0),
    repeated: Object.fromEntries(
      Object.entries(requests).filter(([, count]) => count > 1),
    ),
  };
}
type Load = Awaited<ReturnType<typeof load>>;

/** CLS is the largest session window: shifts under 1 s apart, 5 s at most. */
function cumulativeLayoutShift(shifts: Shift[]) {
  let worst = 0;
  let sum = 0;
  let first = -Infinity;
  let previous = -Infinity;
  for (const { value, atMs } of [...shifts].sort((a, b) => a.atMs - b.atMs)) {
    if (atMs - previous >= 1_000 || atMs - first >= 5_000) {
      sum = 0;
      first = atMs;
    }
    sum += value;
    previous = atMs;
    worst = Math.max(worst, sum);
  }
  return worst;
}

const METRICS: Record<string, [unit: string, read: (l: Load) => number]> = {
  ttfb: ['ms', (l) => l.ttfbMs],
  ready: ['ms', (l) => l.readyMs],
  lcp: ['ms', (l) => l.lcpMs],
  cls: ['score', (l) => cumulativeLayoutShift(l.shifts)],
  longTasks: ['ms', (l) => l.longTasksMs.reduce((a, b) => a + b, 0)],
  jsTransferred: ['bytes', (l) => l.jsTransferredBytes],
  jsEncoded: ['bytes', (l) => l.jsEncodedBytes],
  requests: ['count', (l) => l.requests],
};

function summarize(loads: Load[]) {
  const metrics = Object.fromEntries(
    Object.entries(METRICS).map(([name, [unit, read]]) => {
      const samples = loads.map((l) => Number(read(l).toFixed(4)));
      const sorted = [...samples].sort((a, b) => a - b);
      return [
        name,
        { unit, samples, median: sorted[Math.floor(sorted.length / 2)] },
      ];
    }),
  );
  return {
    metrics,
    lcpElements: [...new Set(loads.map((l) => l.lcpElement))],
    // The worst sample, with the elements that moved.
    largestShifts: loads
      .flatMap((l) => l.shifts)
      .sort((a, b) => b.value - a.value)
      .slice(0, 3),
    consoleErrors: [...new Set(loads.flatMap((l) => l.errors))],
    failedRequests: [...new Set(loads.flatMap((l) => l.failed))],
    // One entry per sample, so an intermittent repeat stays visible.
    repeatedRequests: loads.map((l) => l.repeated),
    waterfalls: loads.map((l) => l.waterfall),
    overflowPx: Math.max(...loads.map((l) => l.overflowPx)),
  };
}

/** Names come from the browser's own accessibility tree. */
async function unnamedControls(page: Page) {
  const tree = await page.locator('body').ariaSnapshot();
  return tree
    .split('\n')
    .map((line) => line.trim())
    .filter((line) =>
      /^- (button|link|textbox|combobox|checkbox|img)(:|$| \[)/u.test(line),
    );
}

async function firstTabStop(page: Page) {
  await page.keyboard.press('Tab');
  return page.evaluate(() => {
    const element = document.activeElement;
    const style = element && getComputedStyle(element);
    return {
      element: element?.tagName.toLowerCase(),
      text: element?.textContent?.trim().slice(0, 60),
      visibleFocus: Boolean(
        style && (style.outlineStyle !== 'none' || style.boxShadow !== 'none'),
      ),
    };
  });
}

async function measure(
  browser: Browser,
  path: string,
  viewport: keyof typeof VIEWPORTS,
) {
  const cold: Load[] = [];
  const warm: Load[] = [];
  let unnamed: string[] = [];
  let focus: Awaited<ReturnType<typeof firstTabStop>> | undefined;
  for (let sample = 0; sample < SAMPLES; sample++) {
    // A new context starts with an empty HTTP cache.
    const context = await browser.newContext({
      viewport: VIEWPORTS[viewport],
      isMobile: viewport === 'mobile',
      hasTouch: viewport === 'mobile',
      extraHTTPHeaders: E2E_ADMIN_HEADERS,
    });
    await context.addInitScript(observe);
    for (const loads of [cold, warm]) {
      const page = await context.newPage();
      loads.push(await load(page, path));
      if (sample === 0 && loads === warm) {
        unnamed = await unnamedControls(page);
        focus = await firstTabStop(page);
      }
      await page.close();
    }
    await context.close();
  }
  return {
    cold: summarize(cold),
    warm: summarize(warm),
    unnamedControls: unnamed,
    firstTabStop: focus,
  };
}

test('frontend scan preserves per-load network evidence and windowed CLS', async ({
  context,
}) => {
  // Keep the scan's real response listener and Resource Timing collection.
  const loads: Load[] = [];
  for (const count of [1, 2, 3]) {
    const page = await context.newPage();
    await page.addInitScript(observe);
    await page.route('**/*', (route) =>
      route.request().isNavigationRequest()
        ? route.fulfill({
            contentType: 'text/html',
            body: `<main></main><script>
              (async () => {
                for (let i = 0; i < ${count}; i++) {
                  await (await fetch('/items?sample=' + i)).text();
                }
                document.querySelector('main').textContent = 'All sample requests finished';
              })();
            </script>`,
          })
        : route.fulfill({ body: 'ok' }),
    );
    loads.push(await load(page, 'https://scan.invalid/'));
    await page.close();
  }

  // Synthetic shifts avoid depending on browser layout or wall-clock timing.
  const shift = (atMs: number): Shift => ({ atMs, value: 0.06, sources: [] });
  loads[0].shifts = [shift(200), shift(1400)];
  loads[1].shifts = [shift(200), shift(500), shift(1500)];
  loads[2].shifts = [0, 900, 1800, 2700, 3600, 4500, 5000].map(shift);

  const report = summarize(loads);
  expect.soft(report.metrics.cls).toMatchObject({
    samples: [0.06, 0.12, 0.36],
    median: 0.12,
  });
  expect
    .soft(report.repeatedRequests)
    .toEqual([{}, { '/items': 2 }, { '/items': 3 }]);
  const resource = {
    path: '/items',
    type: 'fetch',
    startMs: expect.any(Number),
    durationMs: expect.any(Number),
  };
  expect
    .soft(report.waterfalls)
    .toEqual([
      [resource],
      [resource, resource],
      [resource, resource, resource],
    ]);
});

test.describe(() => {
  usePopulatedFixtures();
  test('@frontend-scan measures every Console section', runScan);
});

async function runScan({ browser }: { browser: Browser }) {
  test.skip(
    !process.env['E2E_GREP']?.includes('@frontend-scan'),
    'Measurement only; request it with E2E_GREP=@frontend-scan',
  );
  // 7 routes, 2 viewports, 3 samples, cold and warm: 84 loads of 2-3 s each.
  test.setTimeout(8 * 60_000);
  const routes: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(ROUTES)) {
    const desktop = await measure(browser, path, 'desktop');
    const mobile = await measure(browser, path, 'mobile');
    routes[name] = { path, desktop, mobile };
    console.log(
      `FRONTEND_SCAN ${name} ${JSON.stringify(
        Object.fromEntries(
          Object.entries({ desktop, mobile }).map(([viewport, result]) => [
            viewport,
            Object.fromEntries(
              (['cold', 'warm'] as const).map((state) => [
                state,
                Object.fromEntries(
                  Object.entries(result[state].metrics).map(([key, value]) => [
                    key,
                    value.median,
                  ]),
                ),
              ]),
            ),
          ]),
        ),
      )}`,
    );
  }
  mkdirSync(join(OUTPUT, '..'), { recursive: true });
  writeFileSync(
    OUTPUT,
    `${JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        browser: browser.version(),
        conditions: {
          build: 'production bundle with Firebase emulators and seeded data',
          samples: SAMPLES,
          settleMs: SETTLE_MS,
          viewports: VIEWPORTS,
          throttling: 'none',
        },
        routes,
      },
      null,
      1,
    )}\n`,
  );
  expect(Object.keys(routes)).toEqual(Object.keys(ROUTES));
}
