import type { GapReason } from './ledger';

/** Why a session cannot be archived now. */
export class SessionGap extends Error {
  constructor(readonly reason: GapReason) {
    super(reason);
  }
}
