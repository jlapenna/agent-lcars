import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import * as core from '../hook/herdr-pane';
import {
  CodexRefusedError,
  deliverCodexNotice,
  submitCodexNotice,
} from './codex-notice';
import { codexTerminalTargets, visibleCodexThread } from './codex-target';

const ids = [
  '01a249c7-6775-76d2-8bc0-3bee0b45f32d',
  '01a249c7-6994-73f2-acfa-213eae7e85c8',
  '01a249c7-5abe-7050-9f70-db6ef15adf37',
];
const addresses = ['t13z', 't140', 't141'];
const screen = (id: string) =>
  '› Ask Codex to do anything\n\n  model · ' +
  id +
  ' · main\n  ← for agents · ? for shortcuts\n';

describe('Codex session delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function terminals() {
    const entries = addresses.map((address) => ({
      address,
      state: 'live',
      status: { app: 'codex', state: 'idle' },
      turn: 4,
    }));
    const list = vi.spyOn(core, 'listHerdrCoreTerminals').mockResolvedValue({
      ok: true,
      terminals: entries,
    });
    const screens = ids.map((id) => ({
      how: 'screen',
      complete: true,
      text: screen(id),
    }));
    const read = vi
      .spyOn(core, 'callHerdrCore')
      .mockImplementation(async (_socket, _method, { terminal }) => ({
        ok: true,
        result: screens[addresses.indexOf(String(terminal))],
      }));
    return { entries, screens, list, read };
  }

  it('shares one scan across reporter checks for siblings with the same hook terminal', async () => {
    const { list } = terminals();
    const target = codexTerminalTargets('local', 1000);
    for (const [i, id] of ids.entries())
      expect(await target(id)).toMatchObject({
        kind: 'ready',
        address: addresses[i],
        codex: true,
      });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('remembers whose dialog hides the status line, while its process runs', async () => {
    const { entries, screens } = terminals();
    const entry = Object.assign(entries[0]!, {
      foreground: { name: 'codex', pid: 7 },
    });
    const target = codexTerminalTargets('local');
    const showDialog = () => {
      entry.status.state = 'blocked';
      screens[0]!.text = '  Allow this command?';
    };

    // Never seen before the dialog: nothing says whose it is.
    showDialog();
    expect((await target(ids[0]!)).kind).toBe('unavailable');

    entry.status.state = 'working';
    screens[0]!.text = screen(ids[0]!);
    await target(ids[0]!);
    showDialog();
    expect(await target(ids[0]!)).toEqual({
      kind: 'busy',
      address: addresses[0],
      turn: 4,
      status: 'blocked',
    });

    // A hidden status line without a dialog proves nothing.
    entry.status.state = 'working';
    expect((await target(ids[0]!)).kind).toBe('unavailable');

    entry.status.state = 'blocked';
    entry.foreground.pid = 8;
    expect((await target(ids[0]!)).kind).toBe('unavailable');
  });

  it.each(['← for agents', '? for shortcuts', 'tab to queue message'])(
    'accepts a full ID above %s',
    (hint) => {
      expect(visibleCodexThread('  ' + ids[0] + ' · main\n  ' + hint)).toBe(
        ids[0],
      );
    },
  );

  it.each([
    screen('hidden') + '\n› ' + ids[0],
    screen(ids[0]!) + '  dialog',
    screen(ids[0]!.slice(0, 24)),
    screen(ids[0] + ' · ' + ids[1]),
    '› ' + ids[0] + '\n  tab to queue message',
    '  ' + ids[0] + '\n  tab to queue message in a prompt',
    '  ' + ids[0] + '\n  unknown hint',
  ])(
    'rejects prompt, scrollback, truncated or ambiguous identity %#',
    (text) => {
      expect(visibleCodexThread(text)).toBeUndefined();
    },
  );

  it.each([
    'failed',
    'rejected',
    'incomplete',
    'history',
    'hidden',
    'narrow',
    'no-status',
  ])('isolates a %s sibling without proving absence', async (mode) => {
    const { screens, read, entries } = terminals();
    if (mode === 'failed')
      read.mockResolvedValueOnce({ ok: false, absent: false });
    if (mode === 'rejected')
      read.mockRejectedValueOnce(new Error('unavailable'));
    if (mode === 'incomplete') screens[0]!.complete = false;
    if (mode === 'history') screens[0]!.how = 'history';
    if (mode === 'hidden') screens[0]!.text = screen('hidden');
    if (mode === 'narrow') screens[0]!.text = screen(ids[0]!.slice(0, 24));
    if (mode === 'no-status') entries[0]!.status.state = '';
    const target = codexTerminalTargets('local', 1000);
    expect(await target(ids[1]!)).toMatchObject({
      kind: 'ready',
      address: addresses[1],
      codex: true,
    });
    expect(await target(ids[0]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-identity-unknown',
    });
  });

  it.each([
    'incomplete',
    'no-app',
    'conflicting-app',
    'conflicting-foreground',
  ])('uses %s screen evidence only to veto a duplicate', async (mode) => {
    const { entries, screens } = terminals();
    if (mode === 'incomplete') screens[1]!.complete = false;
    else if (mode === 'conflicting-foreground')
      Object.assign(entries[1]!, { foreground: { name: 'claude' } });
    else
      Object.assign(entries[1]!, {
        status:
          mode === 'no-app' ? null : { app: 'claude-code', state: 'done' },
        foreground: { name: 'codex' },
      });
    const target = codexTerminalTargets('local');
    expect(await target(ids[1]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-identity-unknown',
    });
    screens[1]!.text = screen(ids[0]!);
    expect(await target(ids[0]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-ambiguous',
    });
    expect(await target(ids[2]!)).toMatchObject({
      kind: 'ready',
      address: addresses[2],
    });
  });

  it('retains a wrapper and a working session with no foreground name', async () => {
    const { entries } = terminals();
    Object.assign(entries[0]!, { foreground: { name: 'node' } });
    entries[1]!.status.state = 'working';
    Object.assign(entries[1]!, { foreground: {} });
    const target = codexTerminalTargets('local');
    expect(await target(ids[0]!)).toMatchObject({ kind: 'ready', codex: true });
    expect(await target(ids[1]!)).toMatchObject({
      kind: 'busy',
      acceptsRunning: true,
      codex: true,
    });
  });

  it('refreshes a cached scan when confirming a stale terminal', async () => {
    const { screens, list } = terminals();
    const target = codexTerminalTargets('local', 1000);
    const id = ids[0]!;
    screens[0]!.text = screen(ids[1]!);
    expect(await target(id)).toMatchObject({ reason: 'codex-not-visible' });
    screens[0]!.text = screen(id);
    expect(await target(id, true)).toMatchObject({ kind: 'ready' });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('distinguishes an unidentified turn from a real turn zero', async () => {
    const { entries } = terminals();
    Object.assign(entries[0]!, { turn: undefined });
    entries[1]!.turn = 0;
    const target = codexTerminalTargets('local');
    expect(await target(ids[0]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-identity-unknown',
    });
    expect(await target(ids[1]!)).toMatchObject({
      kind: 'ready',
      address: addresses[1],
      turn: 0,
    });
  });

  it('refuses duplicate evidence even with missing status, multiple UUIDs or a failed third screen', async () => {
    const { entries, screens } = terminals();
    screens[2]!.complete = false;
    screens[1]!.text = screen(ids[0]!);
    entries[1]!.status.state = '';
    const target = codexTerminalTargets('local');
    expect(await target(ids[0]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-ambiguous',
    });
    entries[1]!.status.state = 'idle';
    screens[1]!.text = screen(ids[0] + ' · ' + ids[1]);
    expect(await target(ids[0]!)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-ambiguous',
    });
  });

  it('refreshes delivery scans immediately on a switch, a dialog, a duplicate and a list failure', async () => {
    const { entries, screens, list } = terminals();
    const target = codexTerminalTargets('local');
    const id = ids[0]!;
    expect(await target(id)).toMatchObject({ kind: 'ready' });
    entries[0]!.status.state = 'working';
    expect(await target(id)).toMatchObject({
      kind: 'busy',
      acceptsRunning: true,
      codex: true,
    });
    entries[0]!.status.state = 'blocked';
    expect(await target(id)).toEqual({
      kind: 'busy',
      status: 'blocked',
      address: addresses[0],
      turn: 4,
    });
    screens[1]!.text = screen(id);
    expect(await target(id)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-ambiguous',
    });
    screens[0]!.text = screens[1]!.text = screen(ids[2]!);
    expect(await target(id)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-not-visible',
    });
    list.mockResolvedValueOnce({ ok: false, absent: false });
    expect(await target(id)).toMatchObject({
      kind: 'unavailable',
      reason: 'codex-identity-unknown',
    });
  });

  it('does not enqueue if the final identity check fails after reading receipts', async () => {
    const rpc = vi.fn(async (_method: string) => ({
      data: [],
      nextCursor: null,
    }));
    expect(
      await deliverCodexNotice(rpc, ids[0]!, ['one'], 0, async () => undefined),
    ).toBe(false);
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'thread/queue/list',
      'thread/turns/list',
    ]);
  });

  it('recognizes a receipt when Codex omits optional page cursors and turn timestamps', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'thread/queue/list') return { data: [] };
      if (method === 'thread/turns/list')
        return {
          data: [
            {
              id: 'turn',
              status: 'completed',
              items: [
                {
                  id: 'message',
                  type: 'userMessage',
                  content: [],
                  clientId:
                    'lcars-event/' +
                    createHash('sha256').update('one').digest('hex'),
                },
              ],
            },
          ],
        };
      throw Error(method);
    });
    const render = vi.fn();
    expect(await deliverCodexNotice(rpc, ids[0]!, ['one'], 0, render)).toBe(
      true,
    );
    expect(render).not.toHaveBeenCalled();
  });

  it('reconciles an earlier digest by native client ID before queueing fresh members', async () => {
    const queued: string[] = [];
    const received: string[] = [];
    const rendered: string[][] = [];
    const id = ids[0]!;
    const rpc = vi.fn(
      async (method: string, params: Record<string, unknown>) => {
        expect(params.threadId).toBe(id);
        if (method === 'thread/queue/list')
          return {
            data: queued.map((clientUserMessageId) => ({
              clientUserMessageId,
            })),
            nextCursor: null,
          };
        if (method === 'thread/turns/list')
          return {
            data: [
              {
                startedAt: 123,
                items: received.map((clientId) => ({
                  type: 'userMessage',
                  clientId,
                })),
              },
            ],
            nextCursor: null,
          };
        if (method === 'thread/queue/add') {
          queued.push(String(params.clientUserMessageId));
          return {};
        }
        throw Error(method);
      },
    );
    const render = (group: readonly string[]) => {
      rendered.push([...group]);
      return group.join(',');
    };
    const first = () =>
      deliverCodexNotice(rpc, id, ['one', 'two'], 0, render, async () => {
        throw Error('lost connection after queue accepted');
      });
    await expect(first()).rejects.toThrow('lost connection');
    expect(
      await deliverCodexNotice(
        rpc,
        id,
        ['two', 'three'],
        0,
        render,
        async () => {
          received.push(...queued.splice(0));
        },
      ),
    ).toBe(true);
    expect(await deliverCodexNotice(rpc, id, ['one'], 0, render)).toBe(true);
    expect(rendered).toEqual([['one', 'two'], ['three']]);
  });
  it.each([
    ['queued', () => ({}), 'accepted'],
    [
      'refused',
      () => {
        throw new CodexRefusedError('Codex refused request');
      },
      'Codex refused request',
    ],
    [
      'unknown',
      () => {
        throw new Error('Codex disconnected');
      },
      'Codex disconnected',
    ],
  ] as const)(
    'tells a queue request Codex %s from the others',
    async (expected, add, failure) => {
      const rpc = vi.fn(async (method: string) => {
        if (method === 'thread/queue/add') return add();
        return { data: [], nextCursor: null };
      });
      const seen: string[] = [];
      // No receipt ever arrives, so the wait ends the attempt.
      const attempt = deliverCodexNotice(
        rpc,
        ids[0]!,
        ['one'],
        0,
        () => 'text',
        async () => {
          throw new Error('accepted');
        },
        (state) => seen.push(state),
      );
      await expect(attempt).rejects.toThrow(failure);
      expect(seen).toEqual([expected]);
    },
  );

  it('reports how far a Codex submission got', async () => {
    type Send = NonNullable<Parameters<typeof submitCodexNotice>[5]>;
    const submit = (send: Send, render = () => 'text' as string | undefined) =>
      submitCodexNotice(
        'codex',
        ids[0]!,
        ['one'],
        0,
        async () => render(),
        send,
      );
    // Codex could not be started or its queue could not be read.
    expect(await submit(async () => false)).toBe('unavailable');
    expect(
      await submit(
        async (_binary, _thread, missing, _since, render) => {
          await render(missing);
          return false;
        },
        () => undefined,
      ),
    ).toBe('declined');
    for (const state of ['queued', 'refused', 'unknown'] as const) {
      expect(
        await submit(
          async (_binary, _thread, missing, _since, render, observe) => {
            await render(missing);
            observe?.(state);
            return false;
          },
        ),
      ).toBe(state);
    }
    expect(
      await submit(
        async (_binary, _thread, _missing, _since, _render, observe) => {
          observe?.('queued');
          return true;
        },
      ),
    ).toBe('confirmed');
  });
});
