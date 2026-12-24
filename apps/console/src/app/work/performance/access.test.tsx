import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { ConsolePageSpec } from '../../console-page';
import Page from './page';

const reads = vi.hoisted(() => ({
  recentFactory: vi.fn(),
  getSessionArchive: vi.fn(),
}));
vi.mock('@/lib/factory-store', () => ({ recentFactory: reads.recentFactory }));
vi.mock('@/lib/session-archive', () => ({
  getSessionArchive: reads.getSessionArchive,
}));
vi.mock('../../console-page', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../console-page')>();
  return {
    ...actual,
    consolePage: (spec: ConsolePageSpec<object>) => (route: object) =>
      actual.resolveConsolePage(spec, route),
  };
});
vi.mock('@/auth', () => ({
  auth: async () => ({ user: { login: 'operator', isAdmin: false } }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error('Redirected to ' + url);
  },
}));
vi.mock('../../console-app-shell', () => ({
  ConsoleAppShell: ({ children }: { children: React.ReactNode }) => children,
}));
it('explains the admin requirement before reading outcomes or spend', async () => {
  const page = await Page({});
  render(<MantineProvider>{page}</MantineProvider>);
  expect(
    screen.getByRole('region', { name: 'Performance access' }),
  ).toHaveTextContent('Admin access is required');
  expect(reads.recentFactory).not.toHaveBeenCalled();
  expect(reads.getSessionArchive).not.toHaveBeenCalled();
});
