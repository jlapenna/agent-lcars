import path from 'node:path';

import { createVitestConfig } from '../../vitest.config.base.mts';

// Server tests need neither a browser realm nor React and Mantine setup.
// Keep the Node set complementary so a new test always belongs to one project.
const domTests = [
  '**/*.{test,spec}.{tsx,jsx}',
  'src/app/{operator-reauth,quick-task-preferences,use-decision-snoozes}.test.ts',
];

// The VM pool isolates each file while reusing dependency imports. Next's
// require hook needs a real filename and schedule equality needs native
// structuredClone prototypes. Keep those tests in separate processes.
const forkNodeTests = ['src/proxy.test.ts', 'src/lib/schedule-router.test.ts'];
// Keep process isolation for the location stub (non-configurable inside a VM)
// and the schedule store's strict equality across structuredClone prototypes.
const forkDomTests = [
  'src/app/work/jobs/jobs-panel.test.tsx',
  'src/app/work/schedules/schedule-create-form.test.tsx',
];
const dom = {
  environment: 'jsdom',
  setupFiles: [
    '@jlapenna/fleet-runtime/vitest/jest-dom-setup',
    '@jlapenna/fleet-runtime/vitest/matchmedia-mock',
    path.join(import.meta.dirname, 'vitest-dom.ts'),
  ],
};

export default createVitestConfig({
  dirname: import.meta.dirname,
  projectName: '@agent-lcars/console',
  additionalSetupFiles: [path.join(import.meta.dirname, 'vitest-setup.ts')],
  overrides: {
    // Next.js's own tsconfig forces `"jsx": "preserve"` (its SWC compiler
    // does the JSX transform, not tsc) — Vite 8's default oxc transform
    // picks that up from the nearest tsconfig.json and passes raw JSX
    // through untransformed (docs/vitest-pilot.md, primes/frontend).
    oxc: { jsx: { runtime: 'automatic' } },
    resolve: {
      alias: {
        // The shared compatibility plugin resolves workspace mappings, but
        // this app-local `"@/*": ["./src/*"]` alias is kept explicit so the
        // test config does not depend on tsconfig discovery order.
        '@': path.join(import.meta.dirname, 'src'),
        // jest.preset.js globally maps `server-only` to a no-op via
        // `moduleNameMapper`; Vitest has no config-level equivalent of a
        // *global* moduleNameMapper, so each Next.js app's
        // vitest.config.mts needs this alias explicitly even though the
        // shared base config also declares it (mergeConfig's handling of
        // nested `resolve.alias` isn't reliable enough to skip
        // re-declaring it here — matches Sprinkles/OneCake frontend
        // precedent).
        'server-only': '@jlapenna/fleet-runtime/vitest/server-only-mock',
        'next/server': path.join(
          import.meta.dirname,
          '../../node_modules/next/server.js',
        ),
      },
    },
    test: {
      ...(process.env.CI && { maxWorkers: 2 }),
      // Vitest reads this limit from the root only; inside a project it is
      // ignored, and workers then grow to their share of all memory (#4553).
      vmMemoryLimit: '650MB',
      projects: [
        {
          extends: true,
          test: {
            name: '@agent-lcars/console-node',
            exclude: [...domTests, ...forkNodeTests],
            // Keep the real Firestore clients in their own processes.
            pool: process.env.FIRESTORE_EMULATOR_HOST ? 'forks' : 'vmThreads',
          },
        },
        {
          extends: true,
          test: {
            name: '@agent-lcars/console-node-forks',
            include: forkNodeTests,
          },
        },
        {
          extends: true,
          test: {
            ...dom,
            name: '@agent-lcars/console-dom',
            include: domTests,
            exclude: forkDomTests,
            pool: 'vmThreads',
          },
        },
        {
          extends: true,
          test: {
            ...dom,
            name: '@agent-lcars/console-dom-forks',
            include: forkDomTests,
          },
        },
      ],
      testTimeout: 30000,
      server: {
        deps: {
          inline: ['next-auth'],
        },
      },
      exclude: ['**/node_modules/**'],
    },
  },
});
