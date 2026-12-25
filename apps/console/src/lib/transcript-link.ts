import type {
  TranscriptTextEvent,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';

// The preview reads a bounded tail. Count main-thread text from the end so
// paging, nested tools, elision and identical consecutive replies are harmless.
export async function transcriptLink(
  snapshot: string,
  fromEnd: number,
  event: TranscriptTextEvent,
) {
  const input = JSON.stringify([snapshot, fromEnd, event.role, event.text]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  );
  const check = Array.from(new Uint8Array(digest, 0, 12), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  return '#turn=' + snapshot + '.' + fromEnd + '.' + check;
}

export function turnIndex(
  events: readonly TranscriptTimelineEvent[],
  fromEnd: number,
) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === 'text' && --fromEnd === 0) return i;
  }
  return -1;
}
