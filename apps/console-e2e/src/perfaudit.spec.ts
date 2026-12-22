import { type Browser, type Page, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import { E2E_ADMIN_HEADERS } from './util/e2e-test-utils';

/**
 * Hermetic per-route performance audit for the console frame.
 *
 * Loads every destination cold (desktop 1440x900 and phone 390x844) against
 * the seeded fixtures and prints one '@PERFAUDIT {...}' JSON line per route
 * with CLS (+ per-shift source nodes), LCP, TTFB/DCL/load, transferred JS,
 * long tasks, repeated same-URL requests, console/page errors and horizontal
 * overflow. Desktop routes are measured cold and warm (server route cache
 * warm; a fresh context per measurement).
 *
 * Timing is printed, never asserted: the suite guards the measurement
 * plumbing (routes resolve, ready state reached), not a latency budget.
 * Run it through the hermetic entrypoint:
 *   E2E_GREP='@perfaudit' ./tools/e2e-local.sh
 * Baselines and caveats belong in the audit report that ran it, not here.
 */

interface RouteMetric {
  route: string;
  viewport: string;
  state: 'cold' | 'warm';
  cls: number;
  lcpMs: number | null;
  ttfbMs: number;
  domContentLoadedMs: number;
  loadMs: number;
  jsTransferKb: number;
  jsRequests: number;
  longTasks: { count: number; worstMs: number; totalMs: number };
  consoleErrors: string[];
  pageErrors: string[];
  repeatedRequests: { url: string; count: number }[];
  hOverflowPx: number;
  readyMs: number;
}

const ROUTES: { path: string; label: string }[] = [
  { path: '/', label: 'Bridge' },
  { path: '/inbox', label: 'Inbox' },
  { path: '/agents', label: 'Agents' },
  { path: '/work', label: 'Work' },
  { path: '/sessions', label: 'Sessions' },
  { path: '/costs', label: 'Costs' },
  { path: '/shuttlebay', label: 'Shuttlebay' },
];

usePopulatedFixtures();

async function waitReady(page: Page, label: string, path: string) {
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

const OBSERVE_SCRIPT = `
  (() => {
    const w = window;
    w.__perf = { cls: 0, clsEntries: [], lcp: null, longTasks: [], requests: {}, errors: [], pageErrors: [] };
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) {
            w.__perf.cls += entry.value;
            w.__perf.clsEntries.push({ value: entry.value, sources: (entry.sources || []).map((s) => ({
              node: s.node ? (s.node.tagName + (s.node.className && typeof s.node.className === 'string' ? '.' + s.node.className.split(' ').slice(0,2).join('.') : '')) : '?',
              from: Math.round(s.previousRect ? s.previousRect.top : -1),
              to: Math.round(s.currentRect ? s.currentRect.top : -1),
              dw: s.previousRect ? Math.round(s.currentRect.width - s.previousRect.width) : 0,
              dh: s.previousRect ? Math.round(s.currentRect.height - s.previousRect.height) : 0,
            })) });
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        w.__perf.lcp = entries[entries.length - 1].startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          w.__perf.longTasks.push({ start: Math.round(entry.startTime), dur: Math.round(entry.duration), name: entry.name });
        }
      }).observe({ type: 'longtask', buffered: true });
    } catch (e) { w.__perf.errors.push('observer: ' + e); }
  })();
`;

async function measure(
  browser: Browser,
  route: { path: string; label: string },
  viewport: { width: number; height: number },
  state: 'cold' | 'warm',
): Promise<RouteMetric> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 200));
  });
  page.on('pageerror', (err) => pageErrors.push(String(err).slice(0, 200)));

  const requestCounts = new Map<string, number>();
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (url.origin !== 'http://127.0.0.1:4200') return;
    const key = url.pathname;
    requestCounts.set(key, (requestCounts.get(key) ?? 0) + 1);
  });

  await page.addInitScript(OBSERVE_SCRIPT);
  const navStart = Date.now();
  await page.goto(route.path, { waitUntil: 'commit' });
  await waitReady(page, route.label, route.path);
  const readyMs = Date.now() - navStart;
  // Let post-ready network activity (SSE, follow-up fetches) settle.
  await page.waitForTimeout(3000);

  const metrics = await page.evaluate(() => {
    const w = window as unknown as {
      __perf: {
        cls: number;
        clsEntries: unknown[];
        lcp: number | null;
        longTasks: { start: number; dur: number; name: string }[];
        errors: string[];
      };
    };
    const nav = performance.getEntriesByType(
      'navigation',
    )[0] as PerformanceNavigationTiming;
    const resources = performance.getEntriesByType(
      'resource',
    ) as PerformanceResourceTiming[];
    let jsTransfer = 0;
    let jsRequests = 0;
    const byKind = new Map<string, { n: number; kb: number }>();
    for (const r of resources) {
      const transfer = r.transferSize || r.encodedBodySize || 0;
      const isJs =
        r.initiatorType === 'script' ||
        r.name.endsWith('.js') ||
        r.name.includes('/_next/static/chunks/');
      if (isJs) {
        jsTransfer += transfer;
        jsRequests += 1;
      }
      const kind = r.initiatorType || 'other';
      const agg = byKind.get(kind) ?? { n: 0, kb: 0 };
      agg.n += 1;
      agg.kb += transfer / 1024;
      byKind.set(kind, agg);
    }
    return {
      cls: w.__perf.cls,
      clsEntries: w.__perf.clsEntries,
      lcp: w.__perf.lcp,
      longTasks: w.__perf.longTasks,
      errors: w.__perf.errors,
      ttfb: nav.responseStart,
      dcl: nav.domContentLoadedEventEnd,
      load: nav.loadEventEnd,
      jsTransferKb: jsTransfer / 1024,
      jsRequests,
      byKind: [...byKind.entries()].map(
        ([k, v]) => `${k}:${v.n}/${Math.round(v.kb)}kb`,
      ),
      docHeight: document.documentElement.scrollHeight,
      docWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });

  const repeated = [...requestCounts.entries()]
    .filter(([, n]) => n > 1)
    .map(([url, count]) => ({ url, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const metric: RouteMetric = {
    route: route.path,
    viewport: `${viewport.width}x${viewport.height}`,
    state,
    cls: Number(metrics.cls.toFixed(5)),
    lcpMs: metrics.lcp === null ? null : Math.round(metrics.lcp),
    ttfbMs: Math.round(metrics.ttfb),
    domContentLoadedMs: Math.round(metrics.dcl),
    loadMs: Math.round(metrics.load),
    jsTransferKb: Math.round(metrics.jsTransferKb),
    jsRequests: metrics.jsRequests,
    longTasks: {
      count: metrics.longTasks.length,
      worstMs: metrics.longTasks.reduce((m, t) => Math.max(m, t.dur), 0),
      totalMs: metrics.longTasks.reduce((s, t) => s + t.dur, 0),
    },
    consoleErrors: [...consoleErrors, ...metrics.errors],
    pageErrors,
    repeatedRequests: repeated,
    hOverflowPx: Math.max(0, metrics.docWidth - metrics.innerWidth),
    readyMs,
  };
  console.log(
    `@PERFAUDIT ${JSON.stringify({ metric, clsDetail: metrics.clsEntries, byKind: metrics.byKind, docHeight: metrics.docHeight })}`,
  );
  await context.close();
  return metric;
}

test('@perfaudit desktop audit all routes', async ({ browser }) => {
  test.setTimeout(600_000);
  const viewport = { width: 1440, height: 900 };
  // Warm the server/route cache once before cold measurements.
  const warmPage = await browser.newPage();
  await warmPage.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
  for (const r of ROUTES) {
    await warmPage.goto(r.path);
    await warmPage.waitForTimeout(300);
  }
  await warmPage.close();

  for (const route of ROUTES) {
    await measure(browser, route, viewport, 'cold');
    // Warm: same context reused (cache warm), reload and measure again.
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await page.setExtraHTTPHeaders(E2E_ADMIN_HEADERS);
    await page.goto(route.path);
    await page.waitForTimeout(500);
    await context.close();
    await measure(browser, route, viewport, 'warm');
  }
});

test('@perfaudit mobile audit all routes', async ({ browser }) => {
  test.setTimeout(600_000);
  const viewport = { width: 390, height: 844 };
  for (const route of ROUTES) {
    await measure(browser, route, viewport, 'cold');
  }
});
