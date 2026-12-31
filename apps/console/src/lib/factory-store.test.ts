import { Firestore } from '@google-cloud/firestore';
import { describe, expect, it, vi } from 'vitest';

import {
  processDue,
  recentFactory,
  recordFailure,
  registerMerge,
  reserve,
} from './factory-store';

vi.mock('./deployment', () => ({ isControlPlaneRepository: () => true }));
const emulator = process.env['FIRESTORE_EMULATOR_HOST'];
describe.skipIf(!emulator)('factory transaction boundary', () => {
  it('deduplicates deliveries and reservations, removes stale fields and scopes a canary to one profile', async () => {
    const projectId = 'demo-factory-' + Date.now();
    vi.stubEnv('PROJECT_ID', projectId);
    vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', '(default)');
    const database = new Firestore({ projectId, host: emulator, ssl: false });
    try {
      const repo = { full_name: 'octo/repo', default_branch: 'main' };
      const at = new Date().toISOString();
      const event = {
        repository: repo,
        action: 'closed',
        pull_request: {
          merged: true,
          merged_at: at,
          number: 7,
          base: { ref: 'main' },
          head: { repo, ref: 'feature', sha: 'a'.repeat(40) },
        },
      };
      await Promise.all([registerMerge(event), registerMerge(event)]);
      const errors = vi.fn();
      await processDue(
        Infinity,
        async (r) => {
          if (r.kind === 'delivery') {
            r.total = 1;
            r.passed = 1;
            r.due = Date.now();
          }
        },
        errors,
      );
      await processDue(
        Infinity,
        async (r) => {
          if (r.kind === 'delivery') {
            delete r.passed;
            delete r.total;
          }
        },
        errors,
      );
      expect(errors).not.toHaveBeenCalled();
      const receipts = await recentFactory(Date.now());
      expect(receipts.rows).toHaveLength(1);
      expect(receipts.rows[0]).not.toHaveProperty('passed');
      const failure = {
        at,
        name: 'skill-evals',
        pipeline: 'goose',
        summary: 'provider-limit',
        message: '',
        profile: 'codex',
      };
      for (const id of ['1', '1', '2', '3'])
        await database.runTransaction((tx) =>
          recordFailure(database, tx, {
            ...failure,
            id,
            profile: id === '3' ? 'claude' : 'codex',
          }),
        );
      const groups = (await recentFactory(Date.now())).rows.filter(
        (r) => r.kind === 'group',
      );
      expect(groups).toHaveLength(2);
      expect(groups.find((g) => g.state === 'queued')?.members).toEqual([
        '1',
        '2',
      ]);

      // Start just below the daily cap without making hundreds of writes.
      const now = Date.parse('2026-01-01T23:59:59.999Z');
      const ledger = database.doc('orchestrator-factory-budgets/2026-01-01');
      const keys = Array.from({ length: 999 }, (_, i) => String(i));
      await ledger.set({ keys });
      expect(await reserve('last', now)).toBe(true);
      expect(await reserve('0', now)).toBe(true);
      expect(await reserve('overflow', now)).toBe(false);
      expect((await ledger.get()).get('keys')).toEqual([...keys, 'last']);
      expect(await reserve('overflow', now + 1)).toBe(true);

      // More than one page, including equal timestamps and a previous-week
      // receipt. The old newest-500 read silently lost the prior period.
      const observed = Date.now();
      const receipt = {
        kind: 'delivery',
        repo: 'octo/repo',
        head: 'b'.repeat(40),
        state: 'verified',
        first: true,
        total: 1,
        passed: 1,
      };
      for (let offset = 0; offset < 1001; offset += 400) {
        const batch = database.batch();
        for (let n = offset; n < Math.min(offset + 400, 1001); n++)
          batch.set(
            database.collection('orchestrator-factory').doc('page-' + n),
            {
              ...receipt,
              number: n + 100,
              at: new Date(observed - 1000).toISOString(),
            },
          );
        await batch.commit();
      }
      await database.doc('orchestrator-factory/prior-period').set({
        ...receipt,
        number: 9999,
        at: new Date(observed - 8 * 86400000).toISOString(),
      });
      await database.doc('orchestrator-factory/future').set({
        ...receipt,
        number: 10000,
        at: new Date(observed + 86400000).toISOString(),
      });
      const period = await recentFactory(observed);
      expect(period.rows.filter((r) => r.kind === 'delivery')).toHaveLength(
        1003,
      );
      expect(period.rows).toContainEqual(
        expect.objectContaining({ number: 9999 }),
      );
      expect(period.rows).not.toContainEqual(
        expect.objectContaining({ number: 10000 }),
      );
    } finally {
      vi.unstubAllEnvs();
      await database.terminate();
    }
  });
});
