import { MantineProvider } from '@mantine/core';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { Session } from 'next-auth';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => vi.fn<() => Promise<Session | null>>());
vi.mock('@/auth', () => ({ auth }));
vi.mock('next/navigation', () => ({
  redirect: (href: string) => {
    throw new Error(`redirect:${href}`);
  },
}));
vi.mock('@/lib/github-client', () => ({
  getWatchedRepos: () => [{ owner: 'example', name: 'console' }],
}));
vi.mock('./quick-task-button', () => ({
  QuickTaskButton: ({ initialRepoKey }: { initialRepoKey?: string }) => (
    <button>Quick task: {initialRepoKey ?? 'default'}</button>
  ),
}));
vi.mock('./refresh-button', () => ({
  RefreshButton: ({
    refreshesAuthoritativeQueue,
  }: {
    refreshesAuthoritativeQueue?: boolean;
  }) => (
    <button>
      Refresh: {refreshesAuthoritativeQueue ? 'authoritative queue' : 'route'}
    </button>
  ),
}));
vi.mock('./sign-out-button', () => ({
  SignOutButton: () => <button>Sign out</button>,
}));
vi.mock('./queue-utility-menu', () => ({
  QueueUtilityMenu: ({
    includeNavigation,
    navigationHrefs,
  }: {
    includeNavigation?: boolean;
    navigationHrefs?: Record<string, string>;
    signOutControl: ReactNode;
  }) =>
    includeNavigation ? (
      <ul aria-label="Phone menu">
        {Object.entries(navigationHrefs ?? {}).map(([key, href]) => (
          <li key={key}>{`${key} ${href}`}</li>
        ))}
      </ul>
    ) : (
      <div>Menu</div>
    ),
}));

import {
  type ConsolePageSpec,
  gateConsolePage,
  resolveConsolePage,
} from './console-page';

const admin = {
  user: { login: 'octo', isAdmin: true },
  expires: '',
} as unknown as Session;
const operator = {
  user: { login: 'operator' },
  expires: '',
} as unknown as Session;
const nameless = { user: {}, expires: '' } as unknown as Session;

async function show(spec: ConsolePageSpec<object>, route: object = {}) {
  render(
    <MantineProvider>{await resolveConsolePage(spec, route)}</MantineProvider>,
  );
}

describe('gateConsolePage', () => {
  it('applies each access rule', () => {
    expect(() => gateConsolePage(admin, 'admin')).not.toThrow();
    expect(() => gateConsolePage(operator, 'admin')).toThrow('redirect:/login');
    expect(() => gateConsolePage(null, 'admin')).toThrow('redirect:/login');
    expect(() => gateConsolePage(operator, 'signed-in')).not.toThrow();
    expect(() => gateConsolePage(null, 'signed-in')).toThrow('redirect:/login');
    expect(() => gateConsolePage(operator, 'login')).not.toThrow();
    expect(() => gateConsolePage(nameless, 'login')).toThrow('redirect:/');
  });
});

describe('resolveConsolePage', () => {
  beforeEach(() => auth.mockResolvedValue(admin));
  afterEach(() => cleanup());

  it('frames the body with one header, the destination and both utility slots', async () => {
    await show({
      current: 'sessions',
      title: 'Session detail',
      access: 'admin',
      render: () => ({
        title: 'Fix the flake',
        subtitle: 'CLI session · abc',
        utilities: {
          initialRepoKey: 'example/console',
          refreshesAuthoritativeQueue: true,
        },
        body: <p>Transcript</p>,
      }),
    });

    expect(document.querySelectorAll('.console-header')).toHaveLength(1);
    expect(
      screen.getByRole('heading', { name: 'Fix the flake' }),
    ).toBeInTheDocument();
    expect(
      screen
        .getByRole('link', { name: /Sessions/ })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.getByRole('main')).toHaveTextContent('Transcript');
    for (const slot of ['desktop', 'mobile']) {
      const utilities = document.querySelector<HTMLElement>(
        `.console-utilities--${slot}`,
      );
      expect(utilities).not.toBeNull();
      expect(
        within(utilities!).getByText('Quick task: example/console'),
      ).toBeInTheDocument();
      expect(
        within(utilities!).getByText('Refresh: authoritative queue'),
      ).toBeInTheDocument();
    }
  });

  it('gives the rail and the phone menu the same scoped links', async () => {
    await show({
      current: 'work',
      title: 'Work',
      access: 'signed-in',
      render: () => ({
        subtitle: 'Admitted queue',
        scope: { repoFilter: 'example/console' },
        body: null,
      }),
    });

    const rail = screen.getByRole('navigation', { name: 'Console sections' });
    const menu = screen.getByRole('list', { name: 'Phone menu' });
    for (const [key, label] of [
      ['deck', 'Diagnostics'],
      ['inbox', 'Inbox'],
      ['work', 'Work'],
      ['sessions', 'Sessions'],
    ]) {
      const href = within(rail)
        .getByRole('link', { name: new RegExp(label) })
        .getAttribute('href');
      expect(href).toContain('repo=example%2Fconsole');
      expect(menu).toHaveTextContent(`${key} ${href}`);
    }
    expect(menu).toHaveTextContent('costs /costs?repo=example%2Fconsole');
    expect(within(rail).queryByRole('link', { name: 'Costs' })).toBeNull();
  });

  it('withholds the quick task when the page says the login cannot create work', async () => {
    await show({
      current: 'work',
      title: 'Schedules',
      access: 'signed-in',
      render: () => ({
        subtitle: 'Recurring native work',
        utilities: { includeQuickTask: false },
        body: null,
      }),
    });
    expect(screen.queryByText(/Quick task/)).toBeNull();
  });

  it.each([
    ['signed-in', false],
    ['login', false],
    ['admin', true],
  ] as const)(
    'offers the quick task on a %s page that says nothing: %s',
    async (access, offered) => {
      await show({
        current: 'work',
        title: 'Performance',
        access,
        render: () => ({ subtitle: 'Outcomes', body: null }),
      });
      expect(screen.queryAllByText(/Quick task/).length > 0).toBe(offered);
    },
  );

  it('sends a moved saved link before the gate, whoever follows it', async () => {
    auth.mockResolvedValue(null);
    const render = vi.fn();
    await expect(
      resolveConsolePage(
        {
          current: 'deck',
          title: 'Bridge',
          access: 'admin',
          redirect: () => '/work?stoppedCursor=x',
          render,
        },
        {},
      ),
    ).rejects.toThrow('redirect:/work?stoppedCursor=x');
    expect(render).not.toHaveBeenCalled();
  });

  it('gates before rendering', async () => {
    auth.mockResolvedValue(operator);
    const render = vi.fn();
    await expect(
      resolveConsolePage(
        { current: 'costs', title: 'Costs', access: 'admin', render },
        {},
      ),
    ).rejects.toThrow('redirect:/login');
    expect(render).not.toHaveBeenCalled();
  });
});
