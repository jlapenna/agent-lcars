import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  markHookSessionDelivered,
  MAX_OBSERVED_REPOS,
  readHookSessionState,
  readSessionScope,
  recordSessionScope,
  SESSION_ITSELF,
  shouldShipEvent,
  stillOutside,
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
  const widget = { owner: 'Acme', name: 'Widget' };
  const other = { owner: 'acme', name: 'other' };

  it('has no record for a session no hook has placed', () => {
    expect(readSessionScope(tempState(), 's1')).toBeUndefined();
  });

  it('records each repository once, from the first event on', () => {
    const dir = tempState();
    expect(recordSessionScope(dir, 's1', [widget], true)).toBe(true);
    recordSessionScope(dir, 's1', [{ owner: 'acme', name: 'widget' }], false);
    recordSessionScope(dir, 's1', [widget, other], false);
    expect(readSessionScope(dir, 's1')).toEqual({
      leftScope: false,
      repos: ['acme/widget', 'acme/other'],
    });
  });

  it('marks a session seen outside every allowlisted repository, for good', () => {
    const dir = tempState();
    // Before any state exists: a session that starts out of scope.
    recordSessionScope(dir, 's1', ['outside'], true);
    recordSessionScope(dir, 's1', [widget], false);
    expect(readSessionScope(dir, 's1')).toEqual({ leftScope: true, repos: [] });
    // One directory of several outside is enough.
    recordSessionScope(dir, 's2', [widget], true);
    recordSessionScope(dir, 's2', [widget, 'outside'], false);
    expect(readSessionScope(dir, 's2')).toEqual({
      leftScope: true,
      repos: ['acme/widget'],
    });
    // So is an event that names no directory.
    recordSessionScope(dir, 's3', [], true);
    expect(readSessionScope(dir, 's3')?.leftScope).toBe(true);
  });

  it('marks a session first seen after its beginning', () => {
    const dir = tempState();
    recordSessionScope(dir, 's1', [widget], false);
    expect(readSessionScope(dir, 's1')).toEqual({ leftScope: true, repos: [] });
  });

  it('marks a session that already holds state when its record would begin', () => {
    const dir = tempState();
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 4,
      updatedAt: '2026-10-10T12:00:00.000Z',
    });
    recordSessionScope(dir, 's1', [widget], true);
    expect(readSessionScope(dir, 's1')).toEqual({ leftScope: true, repos: [] });
    // The records are not sessions, and state writes leave them alone.
    writeHookSessionState(dir, {
      version: 1,
      sessionId: 's1',
      seq: 5,
      updatedAt: '2026-10-10T12:01:00.000Z',
    });
    expect(readHookSessionState(dir, 's1')?.seq).toBe(5);
    expect(readSessionScope(dir, 's1')?.leftScope).toBe(true);
  });

  it('marks a session seen in more repositories than it records', () => {
    const dir = tempState();
    for (let i = 0; i <= MAX_OBSERVED_REPOS; i += 1)
      recordSessionScope(
        dir,
        's1',
        [{ owner: 'acme', name: `r${i}` }],
        i === 0,
      );
    const scope = readSessionScope(dir, 's1');
    expect(scope?.repos).toHaveLength(MAX_OBSERVED_REPOS);
    expect(scope?.leftScope).toBe(true);
  });

  it('marks a session when the repository name is not one it can record', () => {
    const dir = tempState();
    recordSessionScope(dir, 's1', [{ owner: 'acme', name: 'bad name' }], true);
    expect(readSessionScope(dir, 's1')).toEqual({ leftScope: true, repos: [] });
  });

  it('adds to the record when a second event also claims the beginning', () => {
    const dir = tempState();
    recordSessionScope(dir, 's1', [widget], true);
    recordSessionScope(dir, 's1', [other], true);
    expect(readSessionScope(dir, 's1')).toEqual({
      leftScope: false,
      repos: ['acme/widget', 'acme/other'],
    });
    // Nothing but the record is left behind.
    expect(fs.readdirSync(path.join(dir, 'hook-sessions'))).toEqual([
      's1.scope',
    ]);
  });

  it.each([
    ['empty', ''],
    ['cut off mid-line', 'acme/wid'],
  ])('marks a session whose record a killed hook left %s', (_name, content) => {
    const record = (dir: string) => path.join(dir, 'hook-sessions', 's1.scope');
    // Read on its own, it is already out of scope.
    const unread = tempState();
    fs.mkdirSync(path.join(unread, 'hook-sessions'), { recursive: true });
    fs.writeFileSync(record(unread), content);
    expect(readSessionScope(unread, 's1')?.leftScope).toBe(true);
    // The next event, of any kind, marks it instead of adding to it: the
    // repository the killed hook saw is unknown.
    for (const begins of [false, true]) {
      const dir = tempState();
      fs.mkdirSync(path.join(dir, 'hook-sessions'), { recursive: true });
      fs.writeFileSync(record(dir), content);
      expect(recordSessionScope(dir, 's1', [widget], begins)).toBe(true);
      expect(fs.readFileSync(record(dir), 'utf8')).toBe(content);
      expect(
        fs.existsSync(path.join(dir, 'hook-sessions', 's1.left-scope')),
      ).toBe(true);
      expect(readSessionScope(dir, 's1')?.leftScope).toBe(true);
    }
  });

  it('spoils the record when the mark cannot be written', () => {
    const dir = tempState();
    recordSessionScope(dir, 's1', [widget], true);
    // A directory where the marker file belongs: it cannot be created.
    fs.mkdirSync(path.join(dir, 'hook-sessions', 's1.left-scope'));
    expect(recordSessionScope(dir, 's1', ['outside'], false)).toBe(true);
    expect(
      fs.readFileSync(path.join(dir, 'hook-sessions', 's1.scope'), 'utf8'),
    ).toBe('acme/widget\n!\n');
    expect(readSessionScope(dir, 's1')?.leftScope).toBe(true);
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

describe('stillOutside', () => {
  const own = { kind: 'tool', by: SESSION_ITSELF } as const;
  const at = (minute: string) => `2026-12-29T12:${minute}:00.000Z`;
  const state = (outsideAt?: string) => ({
    version: 1 as const,
    sessionId: 's1',
    seq: 1,
    updatedAt: at('00'),
    ...(outsideAt && { outsideAt }),
  });

  it('is set by an event from outside, whatever was recorded before it', () => {
    const outside = { ...own, at: at('05'), outside: true };
    expect(stillOutside(state(), outside)).toEqual({ outsideAt: at('05') });
    expect(stillOutside(state(at('01')), outside)).toEqual({
      outsideAt: at('05'),
    });
    expect(stillOutside(state(at('09')), outside)).toEqual({
      outsideAt: at('09'),
    });
  });

  it("is cleared only by the session's own later event from inside", () => {
    expect(stillOutside(state(at('01')), { ...own, at: at('05') })).toEqual({});
    expect(
      stillOutside(state(at('01')), { ...own, at: at('05'), by: 'child' }),
    ).toEqual({ outsideAt: at('01') });
  });
});
