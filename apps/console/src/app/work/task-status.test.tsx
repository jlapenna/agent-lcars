import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { TaskStatus } from './task-status';

afterEach(() => vi.unstubAllGlobals());

it('unpins an update that outgrows the viewport and rechecks content and viewport resizing', () => {
  let height = 300;
  let resized: ResizeObserverCallback = () => undefined;
  const disconnect = vi.fn();
  vi.stubGlobal('innerHeight', 900);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resized = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  const bounds = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => ({ height }) as DOMRect);
  const { unmount } = render(<TaskStatus>Current update</TaskStatus>);
  const panel = screen.getByRole('complementary', {
    name: 'Current status and actions',
  });
  expect(panel).toHaveAttribute('data-sticky', 'true');
  height = 1000;
  act(() => resized([], {} as ResizeObserver));
  expect(panel).toHaveAttribute('data-sticky', 'false');
  height = 500;
  act(() => resized([], {} as ResizeObserver));
  expect(panel).toHaveAttribute('data-sticky', 'true');
  vi.stubGlobal('innerHeight', 400);
  act(() => window.dispatchEvent(new Event('resize')));
  expect(panel).toHaveAttribute('data-sticky', 'false');
  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  bounds.mockRestore();
});

it('keeps an unsent reply mounted as the task parks and resumes', async () => {
  const question = { id: 'org/repo#1', runId: 'org/repo#1/r1' };
  const read = vi
    .fn()
    .mockResolvedValue(Response.json({ ...question, state: 'parked' }));
  vi.stubGlobal('fetch', read);
  const panel = (parked: boolean) => (
    <TaskStatus question={parked ? question : undefined}>
      <textarea aria-label="Reply" />
    </TaskStatus>
  );
  const { rerender } = render(panel(false));
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Unsent' },
  });
  expect(read).not.toHaveBeenCalled();
  await act(async () => rerender(panel(true)));
  expect(screen.getByRole('textbox')).toHaveValue('Unsent');
  rerender(panel(false));
  expect(screen.getByRole('textbox')).toHaveValue('Unsent');
  expect(read).toHaveBeenCalledOnce();
});
