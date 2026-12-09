import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConsoleLiveStatus } from './console-frame-readouts';
import { resetShellStateForTests } from './console-shell-state';
import {
  beginNavigationPending,
  NavigationProgress,
  resetNavigationPendingForTests,
} from './navigation-progress';

let mockPathname = '/';
let mockSearch = '';

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

describe('NavigationProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockPathname = '/';
    mockSearch = '';
    resetNavigationPendingForTests();
    resetShellStateForTests();
  });

  afterEach(() => {
    cleanup();
    resetNavigationPendingForTests();
    vi.useRealTimers();
  });

  it('delays the indicator by 120 ms and clears when the route commits', () => {
    const { rerender } = render(
      <>
        <NavigationProgress />
        <ConsoleLiveStatus />
        {/* Next.js `<Link>` calls `preventDefault()` in its bubble handler. */}
        <a href="/work/123" onClick={(event) => event.preventDefault()}>
          Open work
        </a>
      </>,
    );

    const link = screen.getByRole('link', { name: 'Open work' });
    fireEvent.click(link);

    // Fast navigations (< 120 ms) show neither bar nor Loading status.
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByTestId('console-live-status')).not.toHaveAttribute(
      'data-tone',
      'loading',
    );

    // Past 120 ms, both the top bar and header status signal the wait.
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(
      screen.getByRole('progressbar', { name: 'Loading page' }),
    ).toBeInTheDocument();
    const status = screen.getByTestId('console-live-status');
    expect(status).toHaveAttribute('data-tone', 'loading');
    expect(status).toHaveTextContent('Loading');

    // Committing the new route clears both immediately.
    mockPathname = '/work/123';
    rerender(
      <>
        <NavigationProgress />
        <ConsoleLiveStatus />
        <a href="/work/123">Open work</a>
      </>,
    );
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByTestId('console-live-status')).not.toHaveAttribute(
      'data-tone',
      'loading',
    );
  });

  it('ignores new-tab, hash-only, external, and same-route clicks', () => {
    render(
      <>
        <NavigationProgress />
        <a href="/work/123" target="_blank" rel="noreferrer">
          New tab
        </a>
        <a href="#main-content">Skip</a>
        <a href="https://example.com/external">External</a>
        <a href="/">Same route</a>
      </>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'New tab' }));
    fireEvent.click(screen.getByRole('link', { name: 'Skip' }));
    fireEvent.click(screen.getByRole('link', { name: 'External' }));
    fireEvent.click(screen.getByRole('link', { name: 'Same route' }));
    fireEvent.click(screen.getByRole('link', { name: 'New tab' }), {
      ctrlKey: true,
    });

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('clears a stuck navigation after the safety timeout', () => {
    render(<NavigationProgress />);

    act(() => {
      beginNavigationPending();
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole('progressbar')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});
