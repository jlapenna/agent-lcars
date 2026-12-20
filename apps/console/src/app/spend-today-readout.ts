import { logger } from '@agent-lcars/logging';

import {
  getSessionArchive,
  parseSessionArchiveQuery,
} from '../lib/session-archive';
import { spendTodayReadout } from './bridge-readouts';
import type { ConsoleReadout } from './console-readouts';

export const SPEND_READ_FAILED =
  'Spend unavailable (session archive read failed).';

/**
 * Costs' "Spend today" readout, scoped to `repo` (`owner/name`) when given.
 * One archive read: the fleet figures that once shared the row (runners,
 * queue depth, agents running) are drawn by the frame, Bridge and Shuttlebay
 * (docs/console-information-architecture.md, "Figures"), so Costs no longer
 * pays for their reads.
 */
export async function loadSpendTodayReadout(
  repo?: string,
): Promise<{ readout: ConsoleReadout; warnings: string[] }> {
  const spendArchive = await getSessionArchive(
    parseSessionArchiveQuery({ days: '1', repo }),
    { includeSpend: true },
  ).catch((error: unknown) => {
    logger.error('agent-lcars: spend readout unavailable:', error);
    return undefined;
  });
  return {
    readout: spendTodayReadout(spendArchive),
    warnings: spendArchive === undefined ? [SPEND_READ_FAILED] : [],
  };
}
