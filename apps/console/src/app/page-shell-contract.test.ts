import { existsSync, readFileSync } from 'node:fs';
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
  it('keeps every non-route state in the same higher-order shell', () => {
    for (const file of ['error.tsx', 'not-found.tsx']) {
      const fileSource = source(join(APP_DIRECTORY, file));
      expect(fileSource).toContain('withConsolePageShell');
      expect(fileSource).not.toContain('ConsoleAppShell');
    }
  });

  it('keeps client navigation on the live frame instead of a loading route', () => {
    // A segment `loading.tsx` swaps the current page's frame for a generic
    // one (wrong title, Bridge highlighted) on every client navigation, and
    // the page skeleton behind it then waits out React's 300 ms fallback
    // reveal throttle. Pages stream their own skeletons through
    // `NavSuspense`, which only exists for the first, streamed document.
    expect(existsSync(join(APP_DIRECTORY, 'loading.tsx'))).toBe(false);
  });

  it('keeps the shell and higher-order wrapper server-renderable', () => {
    expect(source(join(APP_DIRECTORY, 'console-app-shell.tsx'))).not.toContain(
      "'use client'",
    );
    expect(
      source(join(APP_DIRECTORY, 'with-console-page-shell.tsx')),
    ).not.toContain("'use client'");
  });
});
