export interface WorkCommandDeps {
  runId?: string;
  runToken?: string;
  fetchImpl: typeof fetch;
  token: (signal?: AbortSignal) => Promise<string>;
  origin: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** The session this command runs in, for `work handoff`, `takeover` and
   * `release`: its id, `unset` outside one, or `unsafe` when the
   * environment names one that cannot be used. An unsafe one is not "no
   * session": the command cannot tell whom it speaks for. */
  session?: () => { readonly id: string } | 'unset' | 'unsafe';
  /** Runs git in the working directory and returns its trimmed output. */
  git?: (args: string[]) => Promise<string>;
}

/** Operator request headers. Inside a dispatched run the bearer is the run's
 * own token, which the Work API accepts from an administrative job and only
 * together with the run it belongs to (docs/repository-jobs.md). */
export async function operatorHeaders(
  deps: Pick<WorkCommandDeps, 'token' | 'runId' | 'runToken'>,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const token = await deps.token(signal);
  return {
    authorization: `Bearer ${token}`,
    ...(deps.runId && token === deps.runToken
      ? { 'x-lcars-run-id': deps.runId }
      : {}),
  };
}
