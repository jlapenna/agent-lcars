import { MantineProvider } from '@mantine/core';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellReadouts } from '../lib/shell-readouts';
import {
  AccountIdentity,
  ConsoleIdentity,
  ConsoleLiveStatus,
  RailEnvironment,
  RailReadouts,
  ReadoutStrip,
} from './console-frame-readouts';
import { ConsoleNavRail } from './console-nav-rail';
import { ConsoleNavigationProvider } from './console-navigation-context';
import {
  publishLiveState,
  resetShellStateForTests,
  ShellIdentityProvider,
} from './console-shell-state';

vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode }) => (
    <a {...props}>{children}</a>
  ),
  useLinkStatus: () => ({ pending: false }),
}));

const admin: ShellReadouts = {
  user: {
    login: 'jlapenna',
    initials: 'JL',
    grants: ['admin', 'work.operator'],
  },
  environment: 'lcars.example.test',
  fleet: { online: 11, capacity: 12, expiresAt: '2999-01-01T00:00:00.000Z' },
  queueDepth: 9,
  liveRuns: 7,
  decisions: 5,
  tokens24h: 3_180_000,
  merged24h: 14,
  observedAt: '2026-10-13T00:00:00.000Z',
};

function respond(body: unknown, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => body })),
  );
}

async function renderFrame() {
  render(
    <MantineProvider>
      <RailReadouts area="Diagnostics" />
      <ConsoleIdentity />
      <ConsoleNavRail current="deck" />
      <ConsoleNavRail current="work" />
    </MantineProvider>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('console frame readouts', () => {
  beforeEach(() => resetShellStateForTests());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the maintainer figures, identity and destination counts', async () => {
    respond(admin);
    await renderFrame();
    expect(screen.getByTestId('rail-readout-fleet')).toHaveTextContent(
      '11/12CI runners online',
    );
    expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('09');
    expect(screen.getByTestId('rail-readout-tokens')).toHaveTextContent(
      '3.18M',
    );
    expect(screen.getByTestId('rail-readout-merged')).toHaveTextContent('14');
    // The header shows the initials alone; Settings lists login and grants.
    expect(screen.getByTestId('console-identity').textContent).toBe('JL');
    expect(
      screen.getByRole('img', { name: 'Signed in as jlapenna' }),
    ).toHaveAttribute('title', 'Signed in as jlapenna');
    expect(screen.getByRole('link', { name: 'Inbox' })).toHaveTextContent(
      '02 · 5Inbox',
    );
    // Live runs ride the Bridge pill; Work carries none, since the rail's
    // queue readout above already shows its depth.
    expect(screen.getByRole('link', { name: 'Bridge' })).toHaveTextContent(
      '01 · 7Bridge',
    );
    expect(screen.getByRole('link', { name: 'Work' })).toHaveTextContent(
      /^01Work$/,
    );
  });

  it('keeps the Developer frame focused on progress at both widths', async () => {
    respond(admin);
    render(
      <>
        <RailReadouts area="Developer" />
        <ReadoutStrip area="Developer" />
      </>,
    );
    for (const layout of ['rail', 'strip']) {
      await waitFor(() =>
        expect(screen.getByTestId(layout + '-readout-queue')).toHaveTextContent(
          '09',
        ),
      );
      expect(screen.getByTestId(layout + '-readout-merged')).toHaveTextContent(
        '14',
      );
      expect(screen.queryByTestId(layout + '-readout-fleet')).toBeNull();
      expect(screen.queryByTestId(layout + '-readout-tokens')).toBeNull();
    }
  });

  it('marks a missing maintainer figure unavailable instead of zero', async () => {
    respond({ ...admin, fleet: undefined, merged24h: undefined });
    await renderFrame();
    expect(screen.getByTestId('rail-readout-fleet')).toHaveTextContent('—');
    expect(screen.getByTestId('rail-readout-merged')).toHaveTextContent('—');
  });

  it('marks a destination count it could not vouch for as unavailable', async () => {
    respond({ ...admin, decisions: undefined });
    await renderFrame();
    expect(screen.getByRole('link', { name: 'Inbox' })).toHaveTextContent(
      '02 · —',
    );
  });

  it('keeps a snapshot time fixed and shows no sync time before a sync', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-13T10:00:00Z'));
      respond(admin);
      render(<ConsoleLiveStatus />);
      await act(async () => {
        await Promise.resolve();
      });
      const status = screen.getByTestId('console-live-status');
      const loaded = status.textContent;
      expect(loaded).toContain('Snapshot');
      expect(loaded).toContain('loaded');
      expect(status.querySelector('time')).toHaveAttribute(
        'datetime',
        '2026-10-13T10:00:00.000Z',
      );
      expect(status.querySelector('time')).toHaveTextContent('3:00:00 AM PDT');
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      expect(status.textContent).toBe(loaded);

      act(() => publishLiveState({ mode: 'connecting', label: 'Connecting' }));
      expect(status).toHaveTextContent('Connecting');
      expect(status).not.toHaveTextContent('synced');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a cached snapshot data age instead of its load time', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-13T10:00:00Z'));
      respond(admin);
      render(<ConsoleLiveStatus dataAt="2026-10-12T08:00:00Z" />);
      await act(async () => {
        await Promise.resolve();
      });
      const status = screen.getByTestId('console-live-status');
      expect(status).toHaveTextContent('Snapshot · data 1d ago');
      expect(status).not.toHaveTextContent('loaded');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives narrow headers the same status on one line', async () => {
    respond(admin);
    render(<ConsoleLiveStatus compact />);
    await act(async () => {
      await Promise.resolve();
    });
    const status = screen.getByTestId('console-live-status-compact');
    expect(status).toHaveTextContent('Snapshot');
    expect(status).not.toHaveTextContent('refresh to update');
    expect(status).toHaveClass('console-live-status--compact');
  });

  it('repeats the rail readouts on one line for narrow screens', async () => {
    respond(admin);
    render(<ReadoutStrip area="Diagnostics" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('strip-readout-fleet')).toHaveTextContent(
      '11/12 CI runners',
    );
    expect(screen.getByTestId('strip-readout-queue')).toHaveTextContent(
      '09 queue',
    );
    expect(screen.getByTestId('strip-readout-merged')).toHaveTextContent(
      '14 merged 24h',
    );
  });

  it('says from the first render whether the strip will carry figures', () => {
    const { container, rerender } = render(<ReadoutStrip area="Diagnostics" />);
    // Outside a limited navigation (a maintainer): figures to reserve.
    expect(container.firstElementChild).toHaveAttribute('data-figures', '');
    // Developer's two figures share the date's line: no second line to hold.
    rerender(<ReadoutStrip area="Developer" />);
    expect(container.firstElementChild).not.toHaveAttribute('data-figures');
    rerender(
      <ConsoleNavigationProvider navigationKeys={['work']}>
        <ReadoutStrip area="Diagnostics" />
      </ConsoleNavigationProvider>,
    );
    expect(container.firstElementChild).not.toHaveAttribute('data-figures');
  });

  it('draws no maintainer marks for a limited session whose read fails', async () => {
    respond({ error: 'Console readouts unavailable' }, false);
    render(
      <ConsoleNavigationProvider navigationKeys={['work']}>
        <ReadoutStrip area="Diagnostics" />
      </ConsoleNavigationProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('strip-readout-fleet')).toBeNull();
  });

  it('holds the rail environment line before the readouts arrive', async () => {
    respond(admin);
    render(<RailEnvironment />);
    // A non-breaking space, so the bottom-aligned head does not move.
    expect(screen.getByTestId('rail-environment').textContent).toBe('\u00a0');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('rail-environment')).toHaveTextContent(
      'lcars.example.test',
    );
  });

  it('names the signed-in identity on the Settings page', async () => {
    respond(admin);
    render(<AccountIdentity />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const identity = screen.getByTestId('console-identity-account');
    expect(identity).toHaveTextContent('JL');
    expect(identity).toHaveTextContent('jlapenna admin · work.operator');
  });

  it('marks a partial token total as a lower bound', async () => {
    respond({ ...admin, tokens24hPartial: true });
    await renderFrame();
    expect(screen.getByTestId('rail-readout-tokens')).toHaveTextContent(
      '3.18M+',
    );
  });

  it('shows no maintainer figures to other sessions', async () => {
    respond({
      user: { login: 'operator', initials: 'OP', grants: ['work.operator'] },
      environment: 'lcars.example.test',
      observedAt: admin.observedAt,
    });
    await renderFrame();
    expect(screen.getByTestId('rail-readout-fleet')).toBeEmptyDOMElement();
    expect(screen.getByRole('link', { name: 'Inbox' })).not.toHaveTextContent(
      '·',
    );
  });

  it('marks every figure unavailable when the read fails', async () => {
    respond({}, false);
    await renderFrame();
    expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent(
      '—Queue depth',
    );
    expect(screen.queryByTestId('console-identity')).toBeNull();
  });

  it("expires the runner figure at its producers' deadline", async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      vi.setSystemTime(new Date('2026-10-13T10:00:00Z'));
      respond({
        ...admin,
        fleet: { ...admin.fleet, expiresAt: '2026-10-13T10:00:05.000Z' },
      });
      await renderFrame();
      expect(screen.getByTestId('rail-readout-fleet')).toHaveTextContent(
        '11/12',
      );
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(screen.getByTestId('rail-readout-fleet')).toHaveTextContent(
        '—CI runners online',
      );
      // The other figures have their own source and stay.
      expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('09');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on a runner figure without a producer deadline', async () => {
    respond({ ...admin, fleet: { online: 11, capacity: 12 } });
    await renderFrame();
    expect(screen.getByTestId('rail-readout-fleet')).toHaveTextContent('—');
  });

  it('shows every figure unavailable once refreshes keep failing', async () => {
    vi.useFakeTimers({
      toFake: [
        'Date',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    try {
      respond(admin);
      await renderFrame();
      expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('09');
      // The session lapses: every later refresh is refused.
      respond({}, false);
      // The first failed refresh is inside its grace: figures still hold.
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('09');
      await act(() => vi.advanceTimersByTimeAsync(10_001));
      for (const key of ['fleet', 'queue', 'tokens', 'merged']) {
        expect(screen.getByTestId(`rail-readout-${key}`)).toHaveTextContent(
          '—',
        );
      }
      expect(screen.getByRole('link', { name: 'Inbox' })).toHaveTextContent(
        '02 · —',
      );
      expect(screen.getByRole('link', { name: 'Bridge' })).toHaveTextContent(
        '01 · —',
      );
      // The identity is not a figure and stays.
      expect(screen.getByTestId('console-identity')).toBeInTheDocument();
      // A refresh that answers again restores the figures.
      respond(admin);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('09');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses fresh figures when a navigation remounts the frame', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      respond(admin);
      await renderFrame();
      expect(fetch).toHaveBeenCalledTimes(1);

      // A client navigation unmounts the old frame before the new one mounts.
      cleanup();
      await renderFrame();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('rail-readout-queue')).toHaveTextContent('9');

      cleanup();
      vi.setSystemTime(Date.now() + 30_000);
      await renderFrame();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the refresh period anchored to the last fetch across navigations', async () => {
    vi.useFakeTimers({
      toFake: [
        'Date',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    try {
      respond(admin);
      await renderFrame();
      expect(fetch).toHaveBeenCalledTimes(1);

      // Navigate 20 s after the fetch: the figures are due 10 s later, not
      // a full period after the remount.
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      cleanup();
      await renderFrame();
      expect(fetch).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(9_999));
      expect(fetch).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(fetch).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the frame at first paint', () => {
  beforeEach(() => resetShellStateForTests());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders the served identity before the readouts arrive', () => {
    const html = renderToStaticMarkup(
      <ShellIdentityProvider identity={admin}>
        <RailEnvironment />
        <ConsoleIdentity />
        <AccountIdentity />
      </ShellIdentityProvider>,
    );
    expect(html).toContain('lcars.example.test');
    expect(html).toContain('data-testid="console-identity"');
    expect(html).toContain('data-testid="console-identity-account"');
    expect(html).toContain('admin · work.operator');
  });

  it('holds the load time slot until the page has loaded', () => {
    const html = renderToStaticMarkup(<ConsoleLiveStatus />);
    expect(html).toContain('console-live-status__reserve');
    expect(html).toContain(' · loaded 12:00:00 PM PST');
  });

  it('lets the readouts replace the served identity', async () => {
    respond({
      ...admin,
      user: { login: 'operator', initials: 'OP', grants: ['work.operator'] },
    });
    render(
      <ShellIdentityProvider identity={admin}>
        <ConsoleIdentity />
        <ConsoleLiveStatus />
      </ShellIdentityProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('console-identity').textContent).toBe('OP');
    expect(
      screen.getByRole('img', { name: 'Signed in as operator' }),
    ).toBeInTheDocument();
    expect(
      screen
        .getByTestId('console-live-status')
        .querySelector('.console-live-status__reserve'),
    ).toBeNull();
  });
});
