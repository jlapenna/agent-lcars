import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { CONSOLE_VIEWS, generateWorkOpenApi } from '@agent-lcars/work';
import { describe, expect, it } from 'vitest';

const app = path.join(import.meta.dirname, '../app');

/** Served by hand-written handlers, outside the generated document. */
const UNDOCUMENTED = ['/jobs', '/credentials'];

describe('CONSOLE_VIEWS', () => {
  it('gives every Console page an API path', () => {
    const pages = globSync('**/page.tsx', { cwd: app })
      .filter((file) => {
        const source = readFileSync(path.join(app, file), 'utf8');
        // Sign-in shows nothing, and a retired route only redirects.
        return (
          file !== 'login/page.tsx' && !source.includes('redirectRetiredRoute')
        );
      })
      .map((file) => `/${path.dirname(file)}`.replace(/^\/\.$/u, '/'))
      .sort();
    expect(CONSOLE_VIEWS.map(({ page }) => page as string).sort()).toEqual(
      pages,
    );
  });

  it('names only paths the API serves', async () => {
    const { paths } = (await generateWorkOpenApi()) as {
      paths: Record<string, { get?: unknown }>;
    };
    const unserved = CONSOLE_VIEWS.map((view) => view.path as string).filter(
      (served) => !UNDOCUMENTED.includes(served) && !paths[served]?.get,
    );
    expect(unserved).toEqual([]);
  });
});
