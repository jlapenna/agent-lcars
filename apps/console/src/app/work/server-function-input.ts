import type { ServerFunction } from '@orpc/next';

/** The input an oRPC server function accepts. Its call signature takes a
 * `ServerFunctionRest` tuple, so `Parameters<F>[0]` no longer names it. */
export type ServerFunctionInput<F> =
  F extends ServerFunction<infer TInput, unknown, infer _TError>
    ? TInput
    : never;
