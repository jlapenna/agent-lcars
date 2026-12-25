import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  markHookSessionDelivered,
  markSessionLeftScope,
  MAX_OBSERVED_REPOS,
  readHookSessionState,
  sessionLeftScope,
  shouldShipEvent,
  withObservedRepo,
  writeHookSessionState,
} from './hook-state';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
const tempState = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-state-'));
  dirs.push(dir);
  return dir;
};

describe('hook session state', () => {
  it('round-trips and rejects a file for another session', () => {
    const dir = tempState();
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 3,
      lastKind: 'tool',
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(readHookSessionState(dir, 's1')).toMatchObject({
      seq: 3,
      lastKind: 'tool',
    });
    fs.renameSync(
      path.join(dir, 'hook-sessions/s1.json'),
      path.join(dir, 'hook-sessions/s2.json'),
    );
    expect(readHookSessionState(dir, 's2')).toBeUndefined();
  });

  it('throttles only tool events', () => {
    const state = {
      version: 1 as const,
      sessionId: 's',
      seq: 1,
      lastShippedAt: '2026-10-10T12:00:00.000Z',
      updatedAt: '2026-10-10T12:00:00.000Z',
    };
    expect(shouldShipEvent('tool', state, '2026-10-10T12:00:05.000Z')).toBe(
      false,
    );
    expect(shouldShipEvent('tool', state, '2026-10-10T12:00:15.000Z')).toBe(
      true,
    );
    expect(shouldShipEvent('stop', state, '2026-10-10T12:00:05.000Z')).toBe(
      true,
    );
    expect(shouldShipEvent('tool', undefined, '2026-10-10T12:00:05.000Z')).toBe(
      true,
    );
  });

  it('records a delivery while keeping the seq and other fields', () => {
    const dir = tempState();
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 1,
      lastShippedAt: '2026-10-10T11:59:00.000Z',
      lastKind: 'stop',
      repoScoped: true,
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(readHookSessionState(dir, 's1')?.lastDeliveredAt).toBeUndefined();
    markHookSessionDelivered(dir, 's1', '2026-10-10T12:00:00.000Z');
    expect(readHookSessionState(dir, 's1')).toEqual({
      version: 1,
      sessionId: 's1',
      seq: 1,
      lastShippedAt: '2026-10-10T11:59:00.000Z',
      lastKind: 'stop',
      repoScoped: true,
      lastDeliveredAt: '2026-10-10T12:00:00.000Z',
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
  });
});

describe('hook session state transcript path', () => {
  it('keeps an absolute path and drops anything else', () => {
    const dir = tempState();
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 1,
      transcriptPath: '/home/op/.claude/projects/p/s1.jsonl',
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(readHookSessionState(dir, 's1')?.transcriptPath).toBe(
      '/home/op/.claude/projects/p/s1.jsonl',
    );
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's2',
      seq: 1,
      transcriptPath: 'relative/s2.jsonl',
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(readHookSessionState(dir, 's2')?.transcriptPath).toBeUndefined();
  });
});

describe('where a session was seen', () => {
  it('collects repositories up to the cap, then gives up', () => {
    let repos: readonly string[] | undefined;
    repos = withObservedRepo(repos, { owner: 'Acme', name: 'Widget' });
    repos = withObservedRepo(repos, { owner: 'acme', name: 'widget' });
    repos = withObservedRepo(repos, undefined);
    expect(repos).toEqual(['acme/widget']);
    for (let i = 1; i < MAX_OBSERVED_REPOS; i += 1)
      repos = withObservedRepo(repos, { owner: 'acme', name: `r${i}` });
    expect(repos).toHaveLength(MAX_OBSERVED_REPOS);
    expect(
      withObservedRepo(repos, { owner: 'acme', name: 'more' }),
    ).toBeUndefined();
    expect(withObservedRepo(repos, { owner: 'acme', name: 'r1' })).toBe(repos);
  });

  it('marks only a session the host already tracks, and keeps the mark', () => {
    const dir = tempState();
    markSessionLeftScope(dir, 'unknown');
    expect(sessionLeftScope(dir, 'unknown')).toBe(false);
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 1,
      repos: ['acme/widget'],
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(sessionLeftScope(dir, 's1')).toBe(false);
    markSessionLeftScope(dir, 's1');
    markSessionLeftScope(dir, 's1');
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 2,
      updatedAt: '2026-10-10T12:01:00.000Z',
    });
    expect(sessionLeftScope(dir, 's1')).toBe(true);
    // The marker is not a session.
    expect(readHookSessionState(dir, 's1')?.seq).toBe(2);
  });
});

describe('hook session state herdr pane', () => {
  it('keeps a resolved pane and drops one with an unsafe shape', () => {
    const dir = tempState();
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 1,
      herdrPaneId: 't36',
      herdrPaneResolved: true,
      herdrPaneCheckedAt: '2026-10-10T11:00:00.000Z',
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    expect(readHookSessionState(dir, 's1')).toMatchObject({
      herdrPaneId: 't36',
      herdrPaneResolved: true,
      herdrPaneCheckedAt: '2026-10-10T11:00:00.000Z',
    });

    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's2',
      seq: 1,
      herdrPaneId: 'laptop/t7',
      herdrPaneResolved: true,
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    const read = readHookSessionState(dir, 's2');
    expect(read?.herdrPaneId).toBeUndefined();
    expect(read?.herdrPaneResolved).toBe(true);
  });

  it('keeps the terminal foreground process only with a valid pane and shape', () => {
    const dir = tempState();
    const base = {
      version: 1 as const,
      seq: 1,
      herdrPaneResolved: true as const,
      updatedAt: '2026-10-10T12:00:00.000Z',
    };
    writeHookSessionState(dir, {
      ...base,
      sessionId: 's1',
      herdrPaneId: 't36',
      herdrForeground: { pid: 800, start: 'boot/123' },
    });
    expect(readHookSessionState(dir, 's1')?.herdrForeground).toEqual({
      pid: 800,
      start: 'boot/123',
    });

    writeHookSessionState(dir, {
      ...base,
      sessionId: 's2',
      herdrForeground: { pid: 800, start: 'boot/123' },
    });
    expect(readHookSessionState(dir, 's2')?.herdrForeground).toBeUndefined();

    writeHookSessionState(dir, {
      ...base,
      sessionId: 's3',
      herdrPaneId: 't36',
      herdrForeground: { pid: 1, start: 'boot/123' },
    });
    expect(readHookSessionState(dir, 's3')?.herdrForeground).toBeUndefined();
  });
});
