import {
  type SessionStopFailureReason,
  sessionStopFailureReason,
} from './session-attention';
import { type TurnFailureWatch } from './transcript-adapter-types';

/** A message of the conversation. Every other line leaves the turn as it is. */
const MESSAGE = /"type":\s*"(?:user|assistant)"/u;

function apiErrorReason(line: string): SessionStopFailureReason | undefined {
  // Most lines are not errors; only a likely one is parsed.
  if (!line.includes('"isApiErrorMessage"')) return undefined;
  try {
    const message = JSON.parse(line) as Record<string, unknown>;
    return message['isApiErrorMessage'] === true
      ? sessionStopFailureReason(message['error'])
      : undefined;
  } catch {
    return undefined;
  }
}

/** Claude Code writes a failed turn's error as the turn's last message. */
export function watchClaudeTurnFailure(
  source: Iterable<string>,
): TurnFailureWatch {
  let reason: SessionStopFailureReason | undefined;
  function* lines(): Generator<string> {
    for (const line of source) {
      if (MESSAGE.test(line) && !/"isSidechain":\s*true/u.test(line))
        reason = apiErrorReason(line);
      yield line;
    }
  }
  return { lines: lines(), reason: () => reason };
}
