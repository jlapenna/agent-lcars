/** The Work API refuses a request with an admission code that its callers
 *  match on. A person reading the Console gets a sentence instead. */
const REFUSALS: Record<string, string> = {
  'task-busy':
    'This item already has a run or a pull request in progress. Check its status before trying again.',
  'duplicate-request':
    'That request was already received. Refresh to see its result.',
  'stale-lease':
    'This item changed while you were looking at it. Refresh and try again.',
  'task-closed': 'This item is closed and takes no more runs.',
};

const CODE = /^[a-z]+(?:-[a-z]+)+$/u;

export function refusalText(message: string): string {
  return (
    REFUSALS[message] ??
    (CODE.test(message)
      ? `The request was refused (${message}). Refresh and try again.`
      : message)
  );
}

/** Rewrites a server function's error, leaving its result untouched. */
export function inPlainWords<
  T extends readonly [{ message: string } | null | undefined, unknown],
>(result: T): T {
  const [error] = result;
  if (error) error.message = refusalText(error.message);
  return result;
}
