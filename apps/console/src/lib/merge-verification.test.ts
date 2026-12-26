import { beforeEach, expect, it, vi } from 'vitest';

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
  readMergeVerificationSetting,
  verifiesMergeAt,
  writeMergeVerificationSetting,
} from './merge-verification';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PROJECT_ID', 'demo-no-project');
  vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', '(default)');
  db.get.mockResolvedValue({ data: () => undefined });
});

it('is on until the first save, and never guesses at invalid data', async () => {
  expect((await readMergeVerificationSetting()).enabled).toBe(true);
  db.get.mockResolvedValue({ data: () => ({ enabled: 'no' }) });
  await expect(readMergeVerificationSetting()).rejects.toThrow();
});

it('records each edit with its actor and rejects a stale one', async () => {
  const before = await readMergeVerificationSetting();
  const edit = { revision: 0, enabled: false };
  const result = await writeMergeVerificationSetting(edit, 'operator');
  const after = db.tx.set.mock.calls[0]![1];
  expect(after).toMatchObject({
    enabled: false,
    revision: 1,
    updatedBy: 'operator',
  });
  expect(db.tx.create).toHaveBeenCalledWith('1', { before, after });
  db.get.mockResolvedValue({ data: () => after });
  expect(await writeMergeVerificationSetting(edit, 'other')).toEqual({
    kind: 'conflict',
    setting: result.setting,
  });
  expect(db.tx.set).toHaveBeenCalledTimes(1);
});

it('covers only pull requests merged since it was last turned on', async () => {
  const early = '2026-12-01T00:00:00.000Z';
  expect(await verifiesMergeAt(early)).toBe(true);
  for (const [revision, enabled] of [false, true].entries()) {
    await writeMergeVerificationSetting({ revision, enabled }, 'operator');
    const saved = db.tx.set.mock.lastCall![1];
    db.get.mockResolvedValue({ data: () => saved });
    expect(await verifiesMergeAt(early)).toBe(false);
    expect(await verifiesMergeAt(new Date().toISOString())).toBe(enabled);
  }
});
