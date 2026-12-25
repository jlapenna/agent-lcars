export interface WorkCommandDeps {
  runId?: string;
  runToken?: string;
  fetchImpl: typeof fetch;
  token: () => Promise<string>;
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
