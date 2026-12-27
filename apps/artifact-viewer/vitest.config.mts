import { createVitestConfig } from '../../vitest.config.base.mts';

export default createVitestConfig({
  dirname: import.meta.dirname,
  projectName: '@agent-lcars/artifact-viewer',
  // `e2e/` belongs to Playwright.
  overrides: { test: { include: ['src/**/*.test.ts'] } },
});
