import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type HookSessionState,
  markSubagentOutside,
  readHookSessionState,
  SESSION_ITSELF,
  writeHookSessionState,
} from './hook-state';
import { type PaneChange, recordPaneChange } from './pane-event';
import { spoolPath } from './spool';

const T0 = '2026-12-25T12:00:00.000Z';
const at = (seconds: number) =>
  new Date(Date.parse(T0) + seconds * 1000).toISOString();

let stateDirectory: string;
beforeEach(() => {
  stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-event-'));
});
afterEach(() => fs.rmSync(stateDirectory, { recursive: true, force: true }));

function store(
  lastKind: HookSessionState['lastKind'],
  more: Partial<HookSessionState> = {},
) {
  writeHookSessionState(stateDirectory, {
    version: 1,
    sessionId: 's1',
    runtime: 'codex',
    seq: 3,
    lastKind,
    ...(lastKind === 'blocked' && { blocked: { at: T0 } }),
    lastShippedAt: T0,
    updatedAt: T0,
    ...more,
  });
}

const record = (change: PaneChange, occurredAt: string) =>
  recordPaneChange(
    { stateDirectory, host: 'h', clientVersion: '1', randomId: () => 'e1' },
    { sessionId: 's1', agent: 'codex' },
    change,
    occurredAt,
  );

const spooled = () =>
  JSON.parse(fs.readFileSync(spoolPath(stateDirectory), 'utf8').trim());

describe('recordPaneChange', () => {
  it('withholds terminal text when an outside subagent precedes the first parent event', async () => {
    await markSubagentOutside(stateDirectory, 's1');
    store('tool');
    await record(
      { kind: 'blocked', reason: 'question', ask: 'Which color?' },
      at(1),
    );
    expect(spooled().blocked).toEqual({ reason: 'question' });
  });

  it('spools a block after the last event', async () => {
    store('tool');
    expect(await record({ kind: 'blocked', reason: 'question' }, at(1))).toBe(
      true,
    );
    expect(spooled()).toMatchObject({
      seq: 4,
      kind: 'blocked',
      occurredAt: at(1),
      blocked: { reason: 'question' },
    });
    expect(readHookSessionState(stateDirectory, 's1')).toMatchObject({
      seq: 4,
      lastKind: 'blocked',
    });
  });

  it('records an error whose own stop was recorded first', async () => {
    store('stop');
    expect(await record({ kind: 'failed' }, at(-5))).toBe(true);
    expect(spooled()).toMatchObject({
      kind: 'stop-failed',
      stopFailure: { reason: 'unknown' },
    });
  });

  it.each([
    ['prompt', { kind: 'failed' }, -5],
    ['tool', { kind: 'failed' }, -5],
    ['stop', { kind: 'failed' }, -11],
    ['end', { kind: 'failed' }, 1],
    ['tool', { kind: 'stopped' }, 1],
    ['blocked', { kind: 'blocked', reason: 'permission' }, 0],
  ] as const)('after %s, ignores %o at %i s', async (last, change, seconds) => {
    store(last);
    expect(await record(change, at(seconds))).toBe(false);
    expect(fs.existsSync(spoolPath(stateDirectory))).toBe(false);
  });

  const hooked = { blocked: { at: T0, by: SESSION_ITSELF } };
  it.each([
    ['a later dialog after its own', {}, 'permission', 1, true],
    ['the dialog a hook announced', hooked, 'permission', 5, false],
    ['a question after a hook’s approval', hooked, 'question', 1, true],
    ['a much later approval', hooked, 'permission', 11, true],
  ] as const)(
    'replaces what is asked only for a new dialog: %s',
    async (_name, more, reason, seconds, replaces) => {
      store('blocked', more);
      const change = { kind: 'blocked', reason, ask: 'git push' } as const;
      expect(await record(change, at(seconds))).toBe(replaces);
      if (!replaces) return;
      expect(spooled().blocked).toEqual({ reason, ask: 'git push' });
      expect(readHookSessionState(stateDirectory, 's1')?.blocked).toEqual({
        at: at(seconds),
      });
    },
  );

  it('leaves out the text once a subagent worked outside the allowlist', async () => {
    store('tool');
    expect(markSubagentOutside(stateDirectory, 's1')).toBe(true);
    const ask = 'git push';
    await record({ kind: 'blocked', reason: 'permission', ask }, at(1));
    expect(spooled().blocked).toEqual({ reason: 'permission' });
  });

  it('adds only its address to the dialog a hook announced', async () => {
    store('blocked', hooked);
    const change = {
      kind: 'blocked',
      reason: 'permission',
      ask: 'Allow?',
      paneId: 't1',
    } as const;
    expect(await record(change, at(1))).toBe(true);
    expect(spooled()).toMatchObject({ herdrPane: { paneId: 't1' } });
    expect(spooled().blocked).toEqual({ reason: 'permission', standing: true });
  });

  it.each([
    [{ kind: 'gone' }, 'end'],
    [{ kind: 'failed' }, 'stop-failed'],
  ] as const)('closes an open question on %o', async (change, kind) => {
    store('stop', { openQuestionAt: T0 });
    expect(await record(change, at(20))).toBe(true);
    expect(spooled().kind).toBe(kind);
    expect(
      readHookSessionState(stateDirectory, 's1')?.openQuestionAt,
    ).toBeUndefined();
  });

  it('shows an open question again once the dialog above it is answered', async () => {
    store('tool', { openQuestionAt: T0 });
    await record({ kind: 'blocked', reason: 'permission' }, at(20));
    expect(spooled().blocked).toEqual({ reason: 'permission', since: at(20) });
    fs.rmSync(spoolPath(stateDirectory));
    await record({ kind: 'answered' }, at(30));
    expect(spooled()).toMatchObject({
      kind: 'heartbeat',
      blocked: { reason: 'question', since: T0, standing: true },
    });
    expect(readHookSessionState(stateDirectory, 's1')).toMatchObject({
      lastKind: 'heartbeat',
      openQuestionAt: T0,
    });
  });

  it('ends a block and forgets it', async () => {
    store('blocked');
    expect(await record({ kind: 'answered' }, at(1))).toBe(true);
    const state = readHookSessionState(stateDirectory, 's1');
    expect(state?.lastKind).toBe('heartbeat');
    expect(state?.blocked).toBeUndefined();
    // The prompt's own hook, recorded late, must not bring it back.
    expect(state?.answeredAt).toBe(at(1));
  });

  it('reports nothing while the session works outside the allowlist', async () => {
    store('tool', { outsideAt: T0 });
    expect(await record({ kind: 'blocked', reason: 'question' }, at(1))).toBe(
      false,
    );
    expect(await record({ kind: 'failed' }, at(1))).toBe(false);
    expect(fs.existsSync(spoolPath(stateDirectory))).toBe(false);
  });
});
