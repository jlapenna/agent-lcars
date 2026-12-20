import { Firestore } from '@google-cloud/firestore';
import { expect, test } from '@playwright/test';

import { usePopulatedFixtures } from './seed';
import {
  E2E_ADMIN_HEADERS,
  useE2eAdminBeforeEach,
} from './util/e2e-test-utils';

function fixtureFirestore() {
  // Write raw telemetry only to the same hermetic database the server reads.
  // Never replace the already-projected HTTP/SSE response in this journey.
  if (
    process.env['E2E_HERMETIC'] !== '1' ||
    process.env['PROJECT_ID'] !== 'demo-no-project' ||
    !/^(127\.0\.0\.1|localhost):[0-9]+$/.test(
      process.env['FIRESTORE_EMULATOR_HOST'] ?? '',
    )
  ) {
    throw new Error(
      'Fleet inventory fixtures require the hermetic loopback emulator',
    );
  }
  return new Firestore({
    projectId: 'demo-no-project',
    databaseId: process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)',
  });
}

useE2eAdminBeforeEach();
usePopulatedFixtures();

test('configured ARC inventory missing and restored reaches server and rendered totals', async ({
  page,
  baseURL,
}, testInfo) => {
  const firestore = fixtureFirestore();
  const collection = firestore.collection('runner-status');
  const survivor = collection.doc('e2e-fixture-arc-lane');
  const restored = collection.doc('e2e-fixture-arc-lane-restored');
  const expectedLanes = 'e2e-fixture-runners,e2e-fixture-runners-restored';
  try {
    const original = (await survivor.get()).data();
    expect(original).toBeDefined();
    expect((await restored.get()).exists).toBe(false);
    await survivor.update({
      expectedLanes,
      updatedAt: new Date().toISOString(),
    });

    const readRunnerStatus = async () => {
      const controller = new AbortController();
      const response = await fetch(
        new URL(
          '/api/runner-status/stream',
          baseURL ?? 'http://127.0.0.1:3000',
        ),
        { headers: E2E_ADMIN_HEADERS, signal: controller.signal },
      );
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Missing SSE response body');
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done)
            throw new Error('Runner status stream closed before snapshot');
          buffer += decoder.decode(value, { stream: true });
          const match = buffer.match(/^data: (.+)$/m);
          if (match) return JSON.parse(match[1]);
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => undefined);
      }
    };

    const missing = await readRunnerStatus();
    expect(missing.lanes).toHaveLength(1);
    expect(missing.lanes[0].expectedLanes).toBe(expectedLanes);
    expect(missing.lanesIncomplete).toBe(true);
    expect(missing.warnings).toContain(
      'Configured ARC lane status is missing.',
    );
    await testInfo.attach('missing-server-projection', {
      body: JSON.stringify(missing),
      contentType: 'application/json',
    });
    // The Bridge's Shuttlebay summary carries the producers' status line.
    await page.goto('/');
    await expect(
      page.getByTestId('readout-shuttlebay').getByTestId('fleet-chip'),
    ).toContainText('GitHub runner status unavailable');
    await expect(page.getByTestId('fleet-online')).toHaveCount(0);

    // Restore the never-published lane without changing either inventory.
    // This lane is genuinely idle in the fixture, not an unavailable zero.
    const zeroCounts = {
      assignedJobs: 0,
      runningJobs: 0,
      pendingJobs: 0,
      idleRunners: 0,
      registeredRunners: 0,
      desiredRunners: 0,
    };
    await restored.set({
      ...original,
      ...zeroCounts,
      lane: 'e2e-fixture-runners-restored',
      expectedLanes,
      updatedAt: new Date().toISOString(),
    });
    const complete = await readRunnerStatus();
    expect(complete.lanes).toHaveLength(2);
    expect(
      complete.lanes.map(
        (lane: { expectedLanes: string }) => lane.expectedLanes,
      ),
    ).toEqual([expectedLanes, expectedLanes]);
    expect(complete.lanesIncomplete).toBeUndefined();
    expect(complete.warnings).not.toContain(
      'Configured ARC lane status is missing.',
    );
    await testInfo.attach('restored-server-projection', {
      body: JSON.stringify(complete),
      contentType: 'application/json',
    });
    // The summary's figure is the ARC runners online, named as such.
    await page.goto('/');
    await expect(page.getByTestId('fleet-online')).toHaveText(/^2( \/ \d+)?$/);
    await expect(page.getByTestId('fleet-busy')).toHaveText('(1 running)');
    await expect(page.getByTestId('readout-shuttlebay')).toContainText(
      'ARC runners online / capacity',
    );
    // Shuttlebay draws the same lanes' busy and registered runners.
    await page.goto('/shuttlebay');
    await expect(page.getByTestId('fleet-runners-busy')).toContainText('1 / 2');
    await expect(page.getByTestId('fleet-runners-registered')).toContainText(
      '2',
    );

    await survivor.update({
      ...zeroCounts,
      updatedAt: new Date().toISOString(),
    });
    const zero = await readRunnerStatus();
    expect(zero.lanesIncomplete).toBeUndefined();
    expect(zero.lanes).toHaveLength(2);
    expect(
      zero.lanes.map(
        (lane: { registeredRunners: number }) => lane.registeredRunners,
      ),
    ).toEqual([0, 0]);
    await testInfo.attach('zero-server-projection', {
      body: JSON.stringify(zero),
      contentType: 'application/json',
    });
    await page.goto('/');
    // A genuinely idle fleet is zero, not unavailable.
    await expect(page.getByTestId('fleet-online')).toHaveText(/^0( \/ \d+)?$/);
    await expect(page.getByTestId('fleet-busy')).toHaveText('(0 running)');
  } finally {
    try {
      await restored.delete();
    } finally {
      await firestore.terminate();
    }
  }
});
