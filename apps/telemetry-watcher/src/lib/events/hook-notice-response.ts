/** Kept dependency-free for the frequently started hook executable. */
export interface HookNoticeResponse {
  ok: true;
  hookNotice: { receipt: string; text: string } | null;
}

// A rendered digest is bounded by the host's 64 KiB text budget. Allow for
// its header, entry numbering and JSON escaping on the private socket.
export const MAX_HOOK_RESPONSE_BYTES = 256 * 1024;

export function parseHookNoticeResponse(
  raw: unknown,
): HookNoticeResponse | undefined {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('ok' in raw) ||
    raw.ok !== true ||
    !('hookNotice' in raw)
  )
    return undefined;
  const notice = raw.hookNotice;
  if (notice === null) return { ok: true, hookNotice: null };
  if (
    typeof notice !== 'object' ||
    !('receipt' in notice) ||
    typeof notice.receipt !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(notice.receipt) ||
    !('text' in notice) ||
    typeof notice.text !== 'string' ||
    !notice.text.startsWith('[lcars-event] ')
  )
    return undefined;
  return {
    ok: true,
    hookNotice: { receipt: notice.receipt, text: notice.text },
  };
}
