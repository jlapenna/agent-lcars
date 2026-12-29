import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ConversationPosition } from './conversation-position';

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState({}, '', '/work?focus=task');
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);
    return 1;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  vi.spyOn(window, 'scrollTo').mockImplementation((_x, y) => {
    Object.defineProperty(window, 'scrollY', {
      value: Number(y),
      configurable: true,
    });
  });
  window.scrollTo(0, 0);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const y =
        (this.dataset.runId === 'r3'
          ? 4000
          : this.dataset.runId === 'r2'
            ? 2000
            : 0) - window.scrollY;
      return {
        top: y,
        bottom: y + 2000,
        y,
        x: 0,
        left: 0,
        right: 800,
        width: 800,
        height: 2000,
        toJSON: () => ({}),
      };
    },
  );
  vi.mocked(HTMLElement.prototype.scrollIntoView).mockImplementation(function (
    this: HTMLElement,
  ) {
    window.scrollTo(0, this.dataset.runId === 'r2' ? 2000 : 0);
  });
});
afterEach(() => vi.restoreAllMocks());

function history(enterLatest = true, version = 1) {
  return (
    <ConversationPosition task="task" enterLatest={enterLatest}>
      <h3 id="conversation-start">Conversation {version}</h3>
      <ol>
        <li data-run-id="r1">Earlier round</li>
        <li id={version === 1 ? 'latest-turn' : undefined} data-run-id="r2">
          Latest round
        </li>
        {version > 1 && (
          <li id="latest-turn" data-run-id="r3">
            Newly arrived round
          </li>
        )}
      </ol>
    </ConversationPosition>
  );
}

it('enters at the latest round on a first visit', async () => {
  render(history());
  await waitFor(() => expect(window.scrollY).toBe(2000));
});

it('keeps a reader above the conversation in place when a new question grows above it', async () => {
  let top = 600;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(
    function (this: HTMLElement) {
      const y = top + (this.dataset.runId === 'r2' ? 2000 : 0) - window.scrollY;
      return {
        top: y,
        bottom: y + 2000,
        y,
        x: 0,
        left: 0,
        right: 800,
        width: 800,
        height: 2000,
        toJSON: () => ({}),
      };
    },
  );
  const view = render(history(false));
  await waitFor(() =>
    expect(sessionStorage.getItem('work:reading:task')).not.toBeNull(),
  );
  top = 1200;
  view.rerender(history(false, 2));
  expect(window.scrollY).toBe(0);
});

it('restores the page position above history rather than a later question on reload', async () => {
  let top = 600;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(
    function (this: HTMLElement) {
      const y = top + (this.dataset.runId === 'r2' ? 2000 : 0) - window.scrollY;
      return {
        top: y,
        bottom: y + 2000,
        y,
        x: 0,
        left: 0,
        right: 800,
        width: 800,
        height: 2000,
        toJSON: () => ({}),
      };
    },
  );
  const view = render(history(false));
  await waitFor(() =>
    expect(sessionStorage.getItem('work:reading:task')).not.toBeNull(),
  );
  view.unmount();
  top = 1200;
  render(history(false));
  await waitFor(() =>
    expect(sessionStorage.getItem('work:reading:task')).not.toBeNull(),
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(window.scrollY).toBe(0);
});

it('does not cancel initial restoration when the browser scrolls before its frame', async () => {
  const frames: FrameRequestCallback[] = [];
  vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  render(history());
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.scroll(window);
  expect(window.cancelAnimationFrame).not.toHaveBeenCalled();
  act(() => frames[0](0));
  expect(window.scrollY).toBe(2000);
});

it('restores earlier reading across live refresh and reload', async () => {
  const first = render(history());
  await waitFor(() => expect(window.scrollY).toBe(2000));
  window.scrollTo(0, 350);
  fireEvent.scroll(window);
  first.rerender(history(true, 2));
  expect(window.scrollY).toBe(350);
  first.unmount();
  window.scrollTo(0, 0);
  render(history());
  await waitFor(() => expect(window.scrollY).toBe(350));
});

it('honors an explicit fragment and keeps an outstanding decision at entry', async () => {
  window.history.replaceState({}, '', '/work?focus=task#conversation-start');
  const first = render(history());
  await waitFor(() =>
    expect(sessionStorage.getItem('work:reading:task')).not.toBeNull(),
  );
  expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
  first.unmount();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/work?focus=task');
  render(history(false));
  await waitFor(() =>
    expect(sessionStorage.getItem('work:reading:task')).not.toBeNull(),
  );
  expect(window.scrollY).toBe(0);
});

it('still opens at the latest round when browser storage is unavailable', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  const view = render(history());
  await waitFor(() => expect(window.scrollY).toBe(2000));
  window.scrollTo(0, 350);
  fireEvent.scroll(window);
  view.rerender(history(true, 2));
  expect(window.scrollY).toBe(350);
});
