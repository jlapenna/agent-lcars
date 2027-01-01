import { type SessionAgent } from '../types';
import { type HostHarness } from './host-harness';

export interface HarnessTranscript {
  /** Name on session documents; `getTranscriptAdapter(agent)` parses it. */
  readonly agent: SessionAgent;
  /** `json-export` is one `{ info, messages }` document, not lines. */
  readonly format: 'jsonl' | 'json-export';
  /** The payload may omit the path; the file is then found by session id. */
  readonly locateBySessionId: boolean;
  /** The adapter reads this file beside the one the hook payload names. */
  readonly siblingFile?: string;
}

export const HARNESS_TRANSCRIPT: Readonly<
  Record<HostHarness, HarnessTranscript>
> = {
  claude: { agent: 'claude-code', format: 'jsonl', locateBySessionId: false },
  codex: { agent: 'codex', format: 'jsonl', locateBySessionId: true },
  opencode: {
    agent: 'opencode',
    format: 'json-export',
    locateBySessionId: false,
  },
  agy: {
    agent: 'antigravity',
    format: 'jsonl',
    locateBySessionId: false,
    // Hooks name transcript_full.jsonl, which the adapter rejects.
    siblingFile: 'transcript.jsonl',
  },
  pi: { agent: 'pi', format: 'jsonl', locateBySessionId: false },
  openclaw: { agent: 'openclaw', format: 'jsonl', locateBySessionId: false },
};
