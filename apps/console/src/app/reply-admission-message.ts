/** Admission does not promise that an executor has started or resumed yet. */
export function replyAdmissionMessage(
  resumed: boolean,
  fresh = false,
  steered = false,
): string {
  if (steered)
    return 'Reply sent. The agent reads it while it works. If this run finishes first, the reply starts the next one.';
  if (fresh && !resumed)
    return 'Reply admitted for a new session as requested.';
  return resumed
    ? 'Reply admitted with a saved transcript. Resume will be attempted when the agent starts.'
    : 'Reply admitted for a fresh session — no resumable transcript.';
}
