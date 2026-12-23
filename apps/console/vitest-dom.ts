import type { MantineProviderProps } from '@mantine/core';
import { cleanup } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, vi } from 'vitest';

// Mantine's testing guide renders under `<MantineProvider env="test">`,
// which disables transitions and portals. Without it a closing Modal stays
// mounted through its 200 ms exit transition, and on a loaded CI runner a
// `waitFor(() => expect(queryByRole('dialog')).toBeNull())` outlives its
// deadline (PR #3170: quick-task-button and item-overflow-menu). Default
// every provider a test mounts, directly or through a component, to the test
// environment; a test can still pass `env` explicitly.
vi.mock('@mantine/core', async (importOriginal) => {
  const mantine = await importOriginal<typeof import('@mantine/core')>();
  const MantineProvider = (props: MantineProviderProps) =>
    createElement(mantine.MantineProvider, { env: 'test', ...props });
  return { ...mantine, MantineProvider };
});

// @testing-library/react only self-registers its per-test `cleanup()` when
// it finds a global `afterEach` (dist/index.js: `typeof afterEach ===
// 'function'`) — true unconditionally under Jest, but only true here if
// `test.globals: true`. The shared factory deliberately sets `globals:
// false` (matches this repo's explicit-import style), so every DOM-tier
// project needs this manually, or later tests in the same file/describe
// see a stale, already-rendered tree.
afterEach(cleanup);

if (typeof window !== 'undefined') {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();

  class ResizeObserver {
    observe() {
      // mock
    }
    unobserve() {
      // mock
    }
    disconnect() {
      // mock
    }
  }
  window.ResizeObserver = ResizeObserver;
}

// jsdom has no `document.fonts` — Mantine's Textarea autosize
// (Autosize.mjs) unconditionally calls
// `document.fonts.addEventListener('loadingdone', ...)`, throwing
// "Cannot read properties of undefined (reading 'addEventListener')"
// the moment any autosizing Textarea mounts (docs/vitest-pilot.md,
// primes/frontend's vitest-setup.ts has the same polyfill).
if (typeof document !== 'undefined' && !document.fonts) {
  (document as unknown as { fonts: unknown }).fonts = {
    addEventListener: () => {
      // noop
    },
    removeEventListener: () => {
      // noop
    },
  };
}
