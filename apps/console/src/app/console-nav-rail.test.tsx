import { fireEvent, render } from '@testing-library/react';
import { createContext, type ReactNode, useContext } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConsoleNavRail } from './console-nav-rail';
import { ShellIdentityProvider } from './console-shell-state';

// Each mocked Link tells useLinkStatus its own href, like Next's per-link
// status context, so a test can put exactly one navigation in flight.
const link = vi.hoisted(() => ({
  pendingHref: undefined as string | undefined,
}));
const HrefContext = createContext<string | undefined>(undefined);

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    prefetch,
    ...props
  }: {
    children: ReactNode;
    href: string;
    prefetch?: boolean | 'auto' | null;
  }) => (
    <HrefContext.Provider value={href}>
      <a href={href} data-prefetch={String(prefetch)} {...props}>
        {children}
      </a>
    </HrefContext.Provider>
  ),
  useLinkStatus: () => ({
    pending: useContext(HrefContext) === link.pendingHref,
  }),
}));

afterEach(() => {
  link.pendingHref = undefined;
});

describe('ConsoleNavRail pending signal', () => {
  it('shows nothing while no navigation is in flight', () => {
    const { container } = render(<ConsoleNavRail current="inbox" />);
    expect(container.querySelector('.lcars-nav-pending')).toBeNull();
  });

  it('marks only the pill whose navigation is in flight', () => {
    link.pendingHref = '/work';
    const { container } = render(<ConsoleNavRail current="inbox" />);
    const markers = [...container.querySelectorAll('.lcars-nav-pending')];
    expect(markers.map((m) => m.closest('a')?.getAttribute('href'))).toEqual([
      '/work',
    ]);
    expect(markers[0].getAttribute('aria-hidden')).toBe('true');
  });
});

describe('ConsoleNavRail prefetch', () => {
  const prefetchOf = (container: HTMLElement, href: string) =>
    container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!.dataset[
      'prefetch'
    ];

  it('prefetches no section on sight', () => {
    const { container } = render(<ConsoleNavRail current="inbox" />);
    const pills = [...container.querySelectorAll('a')];
    expect(pills.length).toBeGreaterThan(1);
    expect(pills.map((pill) => pill.dataset['prefetch'])).toEqual(
      pills.map(() => 'false'),
    );
  });

  it.each(['mouseEnter', 'focus', 'touchStart'] as const)(
    'restores the default prefetch for one section on %s',
    (event) => {
      const { container } = render(<ConsoleNavRail current="inbox" />);
      fireEvent[event](container.querySelector('a[href="/work"]')!);
      expect(prefetchOf(container, '/work')).toBe('auto');
      expect(prefetchOf(container, '/inbox')).toBe('false');
    },
  );
});

describe('ConsoleNavRail count slot', () => {
  const railWithIdentity = (grants: string[]) =>
    renderToStaticMarkup(
      <ShellIdentityProvider
        identity={{
          user: { login: 'jlapenna', initials: 'JL', grants },
          environment: 'lcars.example.test',
        }}
      >
        <ConsoleNavRail current="work" />
      </ShellIdentityProvider>,
    );

  // The counts arrive from the readouts fetch after this markup is already
  // painted. A pill that grows when its count lands slides every sibling in
  // the row, which is what the measured CLS came from, so the slot exists
  // from the first render for exactly the identities that will fill it.
  it('reserves a count slot for an admin before the readouts arrive', () => {
    const html = railWithIdentity(['admin']);
    // Only Inbox carries a count in Developer
    // (docs/console-information-architecture.md, "Figures").
    expect(html.match(/class="lcars-nav-count"/g)).toHaveLength(1);
    const pillsWithCount = [
      ...html.matchAll(/data-destination="([a-z]+)"[^]*?<\/a>/g),
    ]
      .filter(([pill]) => pill.includes('lcars-nav-count'))
      .map(([, key]) => key);
    expect(pillsWithCount).toEqual(['inbox']);
    expect(html).toContain('lcars-nav-index');
  });

  it('reserves nothing for a session that never sees counts', () => {
    expect(railWithIdentity(['work.operator'])).not.toContain(
      'lcars-nav-count',
    );
  });
});

describe('ConsoleNavRail repository scope', () => {
  const hrefOf = (container: HTMLElement, destination: string) =>
    container
      .querySelector(`a[data-destination="${destination}"]`)
      ?.getAttribute('href');

  it('keeps the scope on every destination whose list filters by repository', () => {
    const { container } = render(
      <ConsoleNavRail current="work" repoFilter="octo/app" />,
    );
    expect(container.querySelector('.lcars-area-switch')).toHaveAttribute(
      'href',
      '/?repo=octo%2Fapp',
    );
    expect(hrefOf(container, 'deck')).toBeUndefined();
    expect(hrefOf(container, 'inbox')).toBe('/inbox?repo=octo%2Fapp');
    expect(hrefOf(container, 'work')).toBe('/work?repo=octo%2Fapp');
    expect(hrefOf(container, 'sessions')).toBe('/sessions?repo=octo%2Fapp');
    const diagnostic = render(
      <ConsoleNavRail current="deck" repoFilter="octo/app" />,
    ).container;
    expect(hrefOf(diagnostic, 'costs')).toBe('/costs?repo=octo%2Fapp');
    // Runner capacity opens fleet-wide.
    expect(hrefOf(diagnostic, 'shuttlebay')).toBe('/shuttlebay');
  });

  it("carries the archive's own repository to Costs", () => {
    const { container } = render(
      <ConsoleNavRail
        current="costs"
        archiveQuery={{
          days: 7,
          repo: { owner: 'octo', name: 'app' } as never,
        }}
      />,
    );
    expect(hrefOf(container, 'sessions')).toBeUndefined();
    expect(hrefOf(container, 'costs')).toBe('/costs?days=7&repo=octo%2Fapp');
  });
});
