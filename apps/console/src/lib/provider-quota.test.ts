import { expect, it } from 'vitest';

import { readQuotaWindows } from './provider-quota';

const observedAt = '2026-12-12T19:00:00.000Z';
const now = Date.parse('2026-12-12T19:01:00.000Z');
const row = {
  provider: 'openai',
  scope: 'all',
  window: 'seven_day',
  observedAt,
};

it('preserves observed zero, optional reset and provider freshness', () => {
  const [reading] = readQuotaWindows(
    {
      version: 1,
      windows: [{ ...row, usedRatio: 0, email: 'private@example.test' }],
    },
    now,
  );
  expect(reading).toMatchObject({ usedRatio: 0, stale: false });
  expect(reading).not.toHaveProperty('resetsAt');
  expect(reading).not.toHaveProperty('email');
  const [stale] = readQuotaWindows(
    { version: 1, windows: [{ ...row, resetsAt: observedAt }] },
    now,
  );
  expect(stale).toMatchObject({ stale: true });
  expect(stale).not.toHaveProperty('usedRatio');
  expect(
    readQuotaWindows({ version: 1, windows: [row] }, now + 600_000)[0]?.stale,
  ).toBe(true);
});

it('rejects ambiguous duplicate windows and unknown document versions', () => {
  expect(readQuotaWindows({ version: 1, windows: [row, row] }, now)).toEqual(
    [],
  );
  expect(readQuotaWindows({ version: 2, windows: [row] }, now)).toEqual([]);
});
