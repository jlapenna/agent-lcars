'use server';

import { createServerFunctionable } from '@orpc/next';

import { scheduleRouter } from '@/lib/schedule-router';

import { context } from '../context';
import type { ServerFunctionInput } from '../server-function-input';

const functionable = createServerFunctionable({ context });

const createScheduleFn = functionable(scheduleRouter.create);
const listSchedulesFn = functionable(scheduleRouter.list);
const enableScheduleFn = functionable(scheduleRouter.enable);
const disableScheduleFn = functionable(scheduleRouter.disable);
const updateScheduleFn = functionable(scheduleRouter.update);
const deleteScheduleFn = functionable(scheduleRouter.delete);

// One-line forwarders, not a behavioral difference from the four
// procedures above: this repo's `fleet/use-server-actions-only` lint rule
// requires every export of a file-level 'use server' module to be a
// literal async function (see `work/actions.ts`'s identical comment).
export async function createSchedule(
  input: ServerFunctionInput<typeof createScheduleFn>,
) {
  return createScheduleFn(input);
}
export async function listSchedules(
  input: ServerFunctionInput<typeof listSchedulesFn>,
) {
  return listSchedulesFn(input);
}
export async function enableSchedule(
  input: ServerFunctionInput<typeof enableScheduleFn>,
) {
  return enableScheduleFn(input);
}
export async function disableSchedule(
  input: ServerFunctionInput<typeof disableScheduleFn>,
) {
  return disableScheduleFn(input);
}

export async function updateSchedule(
  input: ServerFunctionInput<typeof updateScheduleFn>,
) {
  return updateScheduleFn(input);
}
export async function deleteSchedule(
  input: ServerFunctionInput<typeof deleteScheduleFn>,
) {
  return deleteScheduleFn(input);
}
