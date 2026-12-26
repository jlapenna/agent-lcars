import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./runner-drive');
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
  isRunDriven,
  readRunnerDriveSetting,
  writeRunnerDriveSetting,
} from './runner-drive';

const saved = (scopes: Record<string, string>) => ({
  data: () => ({
    scopes,
    revision: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
    updatedBy: 'operator',
  }),
});

describe('runner drivers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PROJECT_ID', 'demo-no-project');
    vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', '(default)');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    db.get.mockResolvedValue({ data: () => undefined });
  });

  it('drives only Claude until the first save', async () => {
    expect(await isRunDriven('claude', 'review')).toBe(true);
    expect(await isRunDriven('codex', 'implement')).toBe(false);
  });

  it('keeps reviews on the CLI while a harness is set to all except reviews', async () => {
    db.get.mockResolvedValue(saved({ codex: 'except-reviews', pi: 'all' }));
    expect(await isRunDriven('codex', 'implement')).toBe(true);
    expect(await isRunDriven('codex', 'event')).toBe(true);
    expect(await isRunDriven('codex', 'review')).toBe(false);
    expect(await isRunDriven('pi', 'review')).toBe(true);
    expect(await isRunDriven('claude', 'implement')).toBe(false);
    // It has no driver.
    expect(await isRunDriven('goose', 'recipe')).toBe(false);
  });

  it('uses the CLI when the setting is unreadable or invalid', async () => {
    db.get
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(saved({ claude: 'sometimes' }));
    expect(await isRunDriven('claude', 'implement')).toBe(false);
    expect(await isRunDriven('claude', 'implement')).toBe(false);
  });

  it('records each edit with its actor and rejects a stale one', async () => {
    const before = await readRunnerDriveSetting();
    const edit = { revision: 0, scopes: { claude: 'off' as const } };
    const result = await writeRunnerDriveSetting(edit, 'operator');
    const after = db.tx.set.mock.calls[0]![1];
    expect(after).toMatchObject({
      scopes: { claude: 'off' },
      revision: 1,
      updatedBy: 'operator',
    });
    expect(db.tx.create).toHaveBeenCalledWith('1', { before, after });
    db.get.mockResolvedValue({ data: () => after });
    expect(await writeRunnerDriveSetting(edit, 'other')).toEqual({
      kind: 'conflict',
      setting: result.setting,
    });
    expect(db.tx.set).toHaveBeenCalledTimes(1);
  });
});
