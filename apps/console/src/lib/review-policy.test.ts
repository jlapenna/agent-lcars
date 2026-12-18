import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./review-policy');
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
  return { ref, tx };
});
vi.mock('@google-cloud/firestore', () => ({
  Firestore: class {
    collection() {
      return { doc: () => db.ref };
    }
  },
}));
import {
  readEffectiveReviewPolicy,
  reviewClaimPolicy,
  writeReviewPolicy,
} from './review-policy';

describe('durable review policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PROJECT_ID', 'demo-no-project');
    vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', '(default)');
    vi.stubEnv('AGENT_LCARS_CODE_REVIEWS_ENABLED', 'false');
    db.tx.get.mockResolvedValue({ data: () => undefined });
  });
  it('migrates the pause and records the actor, revision and resume cutoff together', async () => {
    const initial = await readEffectiveReviewPolicy();
    expect(initial).toMatchObject({
      available: true,
      revision: 0,
      automaticModelReviewsEnabled: false,
      manualReviewLabelsEnabled: false,
      automaticApprovalEnabled: false,
    });
    const edit = {
      revision: 0,
      automaticModelReviewsEnabled: true,
      manualReviewLabelsEnabled: false,
      automaticApprovalEnabled: false,
    };
    const result = await writeReviewPolicy(edit, 'operator');
    expect(result.policy.automaticReviewsEnabledSince).toBe(
      result.policy.updatedAt,
    );
    const after = db.tx.set.mock.calls[0]![1];
    expect(db.tx.create).toHaveBeenCalledWith('1', { before: initial, after });
    expect(after).toMatchObject({ revision: 1, updatedBy: 'operator' });
    db.tx.get.mockResolvedValue({ data: () => after });
    expect(await writeReviewPolicy(edit, 'other')).toEqual({
      kind: 'conflict',
      policy: result.policy,
    });
    expect(db.tx.set).toHaveBeenCalledTimes(1);
  });
  it('fails closed when the stored policy enables incompatible automatic modes', async () => {
    const policy = {
      automaticModelReviewsEnabled: true,
      manualReviewLabelsEnabled: true,
      automaticApprovalEnabled: true,
    };
    db.tx.get.mockResolvedValue({
      data: () => ({
        ...policy,
        revision: 1,
        updatedAt: '2026-12-12T00:00:00.000Z',
        updatedBy: 'operator',
        automaticReviewsEnabledSince: null,
      }),
    });
    expect(await readEffectiveReviewPolicy()).toMatchObject({
      available: false,
      automaticModelReviewsEnabled: false,
      manualReviewLabelsEnabled: false,
      automaticApprovalEnabled: false,
    });
  });

  it('closes every gate for invalid or unreachable policy data', async () => {
    db.tx.get
      .mockResolvedValueOnce({
        data: () => ({ automaticModelReviewsEnabled: true }),
      })
      .mockRejectedValueOnce(new Error('unavailable'));
    for (let i = 0; i < 2; i++)
      expect(await readEffectiveReviewPolicy()).toMatchObject({
        available: false,
        automaticModelReviewsEnabled: false,
        manualReviewLabelsEnabled: false,
        automaticApprovalEnabled: false,
      });
  });

  it('derives the claim policy maintenance settles held reviews with, only from a read (#4070)', async () => {
    db.ref.get.mockResolvedValueOnce({ data: () => undefined });
    expect(reviewClaimPolicy(await readEffectiveReviewPolicy())).toEqual({
      excludeReviews: true,
      allowOperatorReviewRequests: false,
      automaticReviewsEnabledSince: null,
    });
    db.ref.get.mockRejectedValueOnce(new Error('unavailable'));
    expect(
      reviewClaimPolicy(await readEffectiveReviewPolicy()),
    ).toBeUndefined();
  });
});
