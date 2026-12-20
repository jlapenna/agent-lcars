import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Anchor to this file's own location rather than process.cwd() so the test
// passes whether vitest runs from the workspace root or from apps/console.
// Note: the global `URL` constructor is jsdom's shim in this project's
// jsdom test environment and mis-resolves `new URL('.', import.meta.url)`
// for file: URLs, so fileURLToPath() is applied directly to the string
// import.meta.url (Node's own implementation) rather than to a `URL`
// instance built from it.
const APP_DIRECTORY = dirname(fileURLToPath(import.meta.url));

function source(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('console page-shell contract', () => {
  it('keeps client navigation on the live frame instead of a loading route', () => {
    // A segment `loading.tsx` swaps the current page's frame for a generic
    // one (wrong title, Bridge highlighted) on every client navigation, and
    // the page skeleton behind it then waits out React's 300 ms fallback
    // reveal throttle. Pages stream their own skeletons through
    // `NavSuspense`, which only exists for the first, streamed document.
    expect(existsSync(join(APP_DIRECTORY, 'loading.tsx'))).toBe(false);
  });

  it('keeps the shell and the page helper server-renderable', () => {
    expect(source(join(APP_DIRECTORY, 'console-app-shell.tsx'))).not.toContain(
      "'use client'",
    );
    expect(source(join(APP_DIRECTORY, 'console-page.tsx'))).not.toContain(
      "'use client'",
    );
  });

  it('declares every routed page through the one page helper', () => {
    // One helper owns the boundaries, gate, header and utilities
    // (docs/console-information-architecture.md, "The page helper"). Login
    // draws no header and the retired routes only redirect.
    const exempt = new Set([
      'login/page.tsx',
      // TEMPORARY: the restored Agents page keeps its pre-#4145 frame until
      // the follow-up moves it onto consolePage; remove this entry then.
      'agents/page.tsx',
      'jobs/page.tsx',
      'jobs/credentials/page.tsx',
    ]);
    const pages = readdirSync(APP_DIRECTORY, { recursive: true })
      .map(String)
      .filter((path) => /(^|\/)page\.tsx$/.test(path) && !exempt.has(path));
    expect(pages.length).toBeGreaterThan(10);
    // The helper renders the utilities and loading frame; a page never does.
    const offenders = pages.filter((page) => {
      const text = source(join(APP_DIRECTORY, page));
      return (
        !text.includes('export default consolePage') ||
        /ConsoleCommandUtilities|NavPageLoading|ConsoleAppShell|-utilities--/.test(
          text,
        )
      );
    });
    expect(offenders).toEqual([]);
  });

  it('builds every filter form from the one toolbar', () => {
    const pages = readdirSync(APP_DIRECTORY, { recursive: true })
      .map(String)
      .filter((path) => /\.tsx$/.test(path) && !/\.test\.tsx$/.test(path));
    const users = pages.filter((path) =>
      /<ConsoleToolbar\b/.test(source(join(APP_DIRECTORY, path))),
    );
    // TEMPORARY: the restored Agents page (as at 830c5a64^) keeps its own
    // toolbar until it moves onto `FilterToolbar`.
    expect([...users].sort()).toEqual([
      'agents/page.tsx',
      'filter-toolbar.tsx',
    ]);
  });
});
