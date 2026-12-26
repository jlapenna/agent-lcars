/** GitHub has not finished computing whether a pull request can merge. It
 * sends no event when it does, so the delivery is retried: an expected wait,
 * not a failure. */
export class MergeabilityPendingError extends Error {
  constructor(repository: string, number: number) {
    super(`GitHub is still computing mergeability of ${repository}#${number}`);
    this.name = 'MergeabilityPendingError';
  }
}

/** A mergeability read that failed, naming its pull request. */
export function mergeabilityReadError(
  repository: string,
  number: number,
  cause: unknown,
): Error {
  return new Error(
    `mergeability of ${repository}#${number} not read: ${cause instanceof Error ? cause.message : 'unknown'}`,
    { cause },
  );
}

/** The individual errors behind a routing failure, however deeply grouped. */
export function routingFailureCauses(error: unknown): unknown[] {
  return error instanceof AggregateError
    ? error.errors.flatMap(routingFailureCauses)
    : [error];
}

/** One line naming each cause. Messages only: an API error object also holds
 * its request. */
export function describeCauses(causes: readonly unknown[]): string {
  return causes
    .map((cause) =>
      cause instanceof Error ? `${cause.name}: ${cause.message}` : 'unknown',
    )
    .join('; ');
}
