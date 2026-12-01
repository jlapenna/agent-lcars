import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ENDED_SUBSCRIPTIONS_FILE,
  fileSubscriptionLedger,
} from './subscription-ledger';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fileSubscriptionLedger', () => {
  it('persists ended subscriptions, superseded counts, and unsubscribes across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-ledger-'));
    dirs.push(dir);
    const now = Date.parse('2026-12-01T20:00:00.000Z');

    const first = fileSubscriptionLedger(dir, () => now);
    first.recordEnded('sub-1', {
      key: 'github:pr:jlapenna/homelab#3971',
      kind: 'merged',
      occurredAt: '2026-12-01T19:59:00.000Z',
      terminalDeliveryId: 'sub-1:evt-7',
      at: now,
    });
    first.addSuperseded('sub-1', 5);
    first.recordUnsubscribed('sub-2', now);

    const filePath = path.join(dir, ENDED_SUBSCRIPTIONS_FILE);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);

    const reloaded = fileSubscriptionLedger(dir, () => now + 1_000);
    expect(reloaded.get('sub-1')).toEqual({
      reason: 'ended',
      key: 'github:pr:jlapenna/homelab#3971',
      kind: 'merged',
      occurredAt: '2026-12-01T19:59:00.000Z',
      terminalDeliveryId: 'sub-1:evt-7',
      supersededCount: 5,
      at: now,
    });
    expect(reloaded.get('sub-2')).toEqual({
      reason: 'unsubscribed',
      at: now,
    });
  });
});
