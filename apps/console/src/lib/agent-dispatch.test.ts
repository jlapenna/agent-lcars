import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./agent-dispatch');
const db = vi.hoisted(() => {
  const get = vi.fn();
  const tx = { get, set: vi.fn(), create: vi.fn() };
  const ref = {
    get,
    collection: () => ({ doc: (id: string) => id }),
    firestore: {
      runTransaction: (callback: (t: typeof tx) => unknown) => callback(tx),
    },
  };
  return { get, ref, tx };
});
vi.mock('@google-cloud/firestore', () => ({
  Firestore: class {
    collection() {
      return { doc: () => db.ref };
    }
  },
}));
import {
  readAgentDispatchSetting,
  writeAgentDispatchSetting,
} from './agent-dispatch';

const saved = (off: string[]) => ({
  data: () => ({
    off,
    onSince: {},
    revision: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
    updatedBy: 'operator',
  }),
});

describe('coding agent dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PROJECT_ID', 'demo-no-project');
    vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', '(default)');
    db.get.mockResolvedValue({ data: () => undefined });
  });

  it('has every agent on until the first save', async () => {
    expect((await readAgentDispatchSetting())?.off).toEqual([]);
  });

  it('is undefined when the setting is unreadable or invalid', async () => {
    db.get
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(saved(['goose']));
    expect(await readAgentDispatchSetting()).toBeUndefined();
    expect(await readAgentDispatchSetting()).toBeUndefined();
  });

  it('records each edit with its actor and rejects a stale one', async () => {
    const before = await readAgentDispatchSetting();
    const edit = { revision: 0, off: ['claude' as const] };
    const result = await writeAgentDispatchSetting(edit, 'operator');
    const after = db.tx.set.mock.calls[0]![1];
    expect(after).toMatchObject({
      off: ['claude'],
      revision: 1,
      updatedBy: 'operator',
    });
    expect(db.tx.create).toHaveBeenCalledWith('1', { before, after });
    db.get.mockResolvedValue({ data: () => after });
    expect(await writeAgentDispatchSetting(edit, 'other')).toEqual({
      kind: 'conflict',
      setting: result.setting,
    });
    expect(db.tx.set).toHaveBeenCalledTimes(1);
  });

  it('records when an agent that was off is turned on again', async () => {
    db.get.mockResolvedValue(saved(['claude', 'pi']));
    await writeAgentDispatchSetting({ revision: 1, off: ['pi'] }, 'operator');
    const after = db.tx.set.mock.calls[0]![1];
    expect(after.onSince).toEqual({ claude: after.updatedAt });
  });
});
