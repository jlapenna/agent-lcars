import { describe, expect, it, vi } from 'vitest';

import * as core from '../hook/herdr-pane';
import { deliverCodexNotice } from './codex-notice';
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
  it('matches three sibling frontends even when every hook reports the first terminal', async () => {
    const list = vi.spyOn(core, 'listHerdrCoreTerminals').mockResolvedValue({
      ok: true,
      terminals: addresses.map((address) => ({
        address,
        state: 'live',
        status: { app: 'codex', state: 'idle' },
        turn: 4,
      })),
    });
    const visible = [...ids];
    const read = vi
      .spyOn(core, 'callHerdrCore')
      .mockImplementation(async (_socket, _method, { terminal }) => ({
        ok: true,
        result: {
          how: 'screen',
          complete: true,
          text: screen(visible[addresses.indexOf(String(terminal))]!),
        },
      }));
    try {
      const target = codexTerminalTargets('local');
      for (const [i, id] of ids.entries())
        expect(await target(id)).toMatchObject({
          kind: 'ready',
          address: addresses[i],
          codex: true,
        });
      expect(list).toHaveBeenCalledTimes(1);
      visible[1] = ids[0]!;
      expect(await codexTerminalTargets('local')(ids[0]!)).toEqual({
        kind: 'unavailable',
        reason: 'codex-ambiguous',
      });
      visible[1] = 'hidden';
      expect(await codexTerminalTargets('local')(ids[0]!)).toEqual({
        kind: 'unavailable',
        reason: 'codex-identity-unknown',
      });
      expect(
        visibleCodexThread(screen('hidden') + '\n› ' + ids[0]),
      ).toBeUndefined();
    } finally {
      list.mockRestore();
      read.mockRestore();
    }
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
});
