import { execFile } from 'node:child_process';

export interface ProgramResult {
  /** Null when the program did not start, or a signal or the timeout ended
   *  it. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program without blocking: `lcars mcp` serves other calls while an
 *  upload runs. */
export function runProgram(
  program: string,
  args: readonly string[],
  timeout: number,
): Promise<ProgramResult> {
  return new Promise((resolve) => {
    execFile(
      program,
      [...args],
      { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const status = error
          ? typeof error.code === 'number'
            ? error.code
            : null
          : 0;
        resolve({
          status,
          stdout,
          stderr: stderr || (status === null ? (error?.message ?? '') : ''),
        });
      },
    );
  });
}
