import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyGhFailure } from './github-stream-failure';
import {
  classifyPreviewStatus,
  githubReader,
  openGithubPreviewListener,
} from './github-stream-process';

describe('classifyPreviewStatus', () => {
  it('counts only the routine close as a reconnect', () => {
    expect(classifyPreviewStatus('Event stream closed, reconnecting.')).toBe(
      'reconnect',
    );
    expect(
      classifyPreviewStatus(
        'Event stream failed, reconnecting: connection reset by peer',
      ),
    ).toBe('error');
    expect(
      classifyPreviewStatus(
        'Could not attach the event stream, retrying: 502 Bad Gateway',
      ),
    ).toBe('error');
    expect(classifyPreviewStatus('Subscription expired')).toBe('error');
  });

  it('recognizes attachment and ignores other lines', () => {
    expect(classifyPreviewStatus('Listening for events.\n')).toBe('attached');
    expect(
      classifyPreviewStatus('Listening for events on a new subscription.'),
    ).toBe('attached');
    expect(
      classifyPreviewStatus(
        'Changes made before this point are not reported; read the current state now.',
      ),
    ).toBeUndefined();
  });
});

describe('openGithubPreviewListener', () => {
  const originalPath = process.env['PATH'];
  let bin: string;
  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), 'fake-gh-'));
    process.env['PATH'] = `${bin}${path.delimiter}${originalPath}`;
  });
  afterEach(() => {
    process.env['PATH'] = originalPath;
    rmSync(bin, { recursive: true, force: true });
  });
  const gh = (script: string) =>
    writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
  const open = (onEvent = vi.fn()) =>
    openGithubPreviewListener(
      'https://github.com/acme/widgets/pull/8',
      vi.fn(),
      onEvent,
    );

  it('starts gh with one Go scheduler thread', async () => {
    gh(
      'echo "Listening for events." >&2; echo "{\\"procs\\":\\"$GOMAXPROCS\\"}"',
    );
    const onEvent = vi.fn();
    const listener = open(onEvent);
    await listener.ready;
    await listener.closed;
    expect(onEvent).toHaveBeenCalledWith({ procs: '1' });
  });

  it.each([false, true])(
    'bounds a gap from the first detach (recovered=%s)',
    async (recovered) => {
      gh(`echo 'Listening for events.' >&2
echo 'Event stream failed, reconnecting: reset' >&2
echo 'Could not attach the event stream, retrying: unavailable' >&2
${recovered ? "echo 'Listening for events.' >&2" : ''}
exec sleep 5`);
      vi.useFakeTimers();
      let signal: () => void;
      const status = new Promise<void>((resolve) => {
        signal = resolve;
      });
      let attaches = 0;
      let detaches = 0;
      const listener = openGithubPreviewListener(
        'https://github.com/acme/widgets/pull/8',
        () => {
          if (++attaches === 2) signal();
        },
        vi.fn(),
        () => {
          if (++detaches === 1) vi.advanceTimersByTime(15_000);
          else if (!recovered) signal();
        },
      );
      try {
        await listener.ready;
        await status;
        expect(vi.getTimerCount()).toBe(recovered ? 0 : 1);
        vi.advanceTimersByTime(5000);
        expect(vi.getTimerCount()).toBe(0);
        if (recovered) await listener.stop();
        expect(await listener.closed).toBe(
          recovered ? 'gh-failed' : 'timed-out',
        );
      } finally {
        vi.useRealTimers();
        await listener.stop();
      }
    },
  );

  it('says the host is at its limit when Go cannot create a thread', async () => {
    gh(
      'echo "runtime: failed to create new OS thread (have 5 already; errno=11)" >&2; exit 2',
    );
    await expect(open().ready).rejects.toMatchObject({ reason: 'host-limit' });
  });

  it('names a refusal by GitHub without repeating its text', async () => {
    gh(
      'echo "HTTP 403: Event subscriptions are not enabled for this account" >&2; exit 1',
    );
    await expect(open().ready).rejects.toMatchObject({ reason: 'not-enabled' });
  });

  it('says gh is missing', async () => {
    process.env['PATH'] = bin;
    await expect(open().ready).rejects.toMatchObject({ reason: 'gh-missing' });
    await expect(githubReader().get('user')).rejects.toMatchObject({
      reason: 'gh-missing',
    });
  });

  it('tells its planned renewal from a failure after it attached', async () => {
    gh('echo "Listening for events." >&2; exit 8');
    const renewed = open();
    await renewed.ready;
    expect(await renewed.closed).toBeUndefined();
    gh(
      'echo "Listening for events." >&2; echo "fatal error: newosproc" >&2; exit 2',
    );
    const failed = open();
    await failed.ready;
    expect(await failed.closed).toBe('host-limit');
  });

  it('tells a read that took too long from one that said too much', async () => {
    gh('exec sleep 5');
    await expect(
      githubReader({ timeout: 50 }).get('user'),
    ).rejects.toMatchObject({ reason: 'timed-out' });
    gh('echo 123456789; exec sleep 5');
    await expect(
      githubReader({ maxBuffer: 4 }).get('user'),
    ).rejects.toMatchObject({ reason: 'gh-failed' });
  });

  it('starts none of the waiting reads after a stop', async () => {
    gh(`echo x >> "${bin}/ran"; sleep 0.1; echo 1`);
    const reader = githubReader();
    const reads = Array.from({ length: 12 }, () => reader.get('user'));
    const settled = Promise.allSettled(reads);
    await vi.waitFor(() =>
      expect(readFileSync(path.join(bin, 'ran'), 'utf8')).toBe('x\n'.repeat(4)),
    );
    reader.stop();
    await settled;
    expect(readFileSync(path.join(bin, 'ran'), 'utf8')).toBe('x\n'.repeat(4));
  });

  it('runs at most four reads at a time, and all of them', async () => {
    // Each read counts the reads that run beside it.
    gh(`d="${bin}/run"; mkdir -p "$d"; : > "$d/$$"; sleep 0.05
set -- "$d"/*; echo $#; rm "$d/$$"`);
    const { get } = githubReader();
    const beside = await Promise.all(
      Array.from({ length: 12 }, () => get('user')),
    );
    expect(beside).toHaveLength(12);
    expect(Math.max(...beside.map(Number))).toBeLessThanOrEqual(4);
  });
});

describe('classifyGhFailure', () => {
  it.each([
    ['EAGAIN', '', 'host-limit'],
    ['ENOMEM', '', 'host-limit'],
    [1, 'fatal error: newosproc', 'host-limit'],
    [
      1,
      'request rejected, or the subscription limit may have been reached',
      'subscription-limit',
    ],
    [1, 'HTTP 422: Subscription limit exceeded', 'subscription-limit'],
    [
      1,
      'event subscriptions are in preview and not enabled for this account',
      'not-enabled',
    ],
    [1, 'HTTP 403: API rate limit exceeded for user', 'rate-limited'],
    [4, 'To get started with GitHub CLI, run: gh auth login', 'gh-signed-out'],
    [1, 'gh: Not Found (HTTP 404)', 'not-found'],
    [1, 'something new', 'gh-failed'],
  ] as const)('%s %s is %s', (code, stderr, reason) => {
    expect(classifyGhFailure(code, stderr)).toBe(reason);
  });
});
