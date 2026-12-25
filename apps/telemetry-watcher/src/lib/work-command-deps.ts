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
  /** The session this command runs in, for `work handoff` and `takeover`. */
  sessionId?: () => string | undefined;
  /** Runs git in the working directory and returns its trimmed output. */
  git?: (args: string[]) => Promise<string>;
}
