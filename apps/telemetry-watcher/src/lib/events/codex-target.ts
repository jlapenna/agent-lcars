import { asRecord, isHerdrPaneId } from '@agent-lcars/telemetry';

import { callHerdrCore, listHerdrCoreTerminals } from '../hook/herdr-pane';
import { isHookRuntime } from '../hook/hook-payload';
import type { TargetCheck } from './terminal-target';

export const codexThreadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

// Only the configured TUI status line identifies a thread. Keep conflicting
// IDs as evidence against a match, never as possible delivery addresses.
function footerIds(screen: string): string[] {
  const lines = screen.trimEnd().split('\n');
  const hint = lines.at(-1)?.trim() ?? '';
  if (
    !/^(?:← for agents|\? for shortcuts|tab to queue message)(?:$| · | {2,})/u.test(
      hint,
    )
  )
    return [];
  const footer = lines.at(-2);
  if (!footer?.startsWith('  ')) return [];
  return footer
    .trim()
    .split(' · ')
    .filter((part) => codexThreadId.test(part));
}

export function visibleCodexThread(screen: string): string | undefined {
  const ids = footerIds(screen);
  return ids.length === 1 ? ids[0] : undefined;
}

interface Screen {
  ids: string[];
  address: string;
  status?: string;
  turn: number;
  pid?: number;
}

async function snapshot(socket: string) {
  const list = await listHerdrCoreTerminals(socket).catch(() => undefined);
  if (!list?.ok || !Array.isArray(list.terminals)) return undefined;
  const screens: Screen[] = [];
  const issues = {
    failed: 0,
    incomplete: 0,
    unidentified: 0,
    missingStatus: 0,
  };
  await Promise.all(
    list.terminals.map(async (entry: unknown) => {
      const terminal = asRecord(entry);
      const status = asRecord(terminal?.['status']);
      const address = terminal?.['address'];
      if (terminal?.['state'] !== 'live') return;
      const app = status?.['app'];
      const { name: foreground, pid } = asRecord(terminal['foreground']) ?? {};
      // A stale app status can disagree with the foreground. Such a screen
      // can contradict uniqueness or absence, but cannot authorize a send.
      if (app !== 'codex' && foreground !== 'codex') return;
      if (typeof address !== 'string' || !isHerdrPaneId(address)) {
        issues.unidentified++;
        return;
      }
      const read = await callHerdrCore(socket, 'terminal.read', {
        terminal: address,
        lines: 0,
      }).catch(() => undefined);
      if (!read?.ok) {
        issues.failed++;
        return;
      }
      const screen = asRecord(read.result);
      const text = screen?.['text'];
      // A partial screen can contradict uniqueness but can never authorize
      // delivery. History, even if it ends in a footer, is not a live screen.
      const live = screen?.['how'] === 'screen' && typeof text === 'string';
      const complete = live && screen['complete'] === true;
      const ids = live ? footerIds(text) : [];
      if (!complete) issues.incomplete++;
      else if (ids.length !== 1) issues.unidentified++;
      const state = status?.['state'];
      const turn = terminal['turn'];
      // Wrappers and tool processes may share the terminal. Only another
      // identified harness contradicts Codex's status and the visible footer.
      const otherHarness =
        (isHookRuntime(foreground) && foreground !== 'codex') ||
        foreground === 'claude-code' ||
        foreground === 'antigravity';
      const valid =
        app === 'codex' &&
        !otherHarness &&
        typeof state === 'string' &&
        state.length > 0 &&
        typeof turn === 'number' &&
        Number.isSafeInteger(turn) &&
        turn >= 0;
      if (!valid) issues.missingStatus++;
      screens.push({
        ids,
        address,
        status: complete && valid ? state : undefined,
        turn: valid ? turn : 0,
        ...(typeof pid === 'number' && { pid }),
      });
    }),
  );
  return { screens, issues };
}

/** Only reporter ticks reuse a snapshot. Delivery checks, including the
 * last check before queue/add, must see switches and newly opened dialogs. */
export function codexTerminalTargets(socket: string, cacheMs = 0) {
  let cached: ReturnType<typeof snapshot> | undefined;
  let expires = 0;
  // A dialog hides the status line that names the thread, so each terminal's
  // thread is remembered from before it, for as long as its process runs.
  const lastThread = new Map<string, { id: string; pid: number }>();
  return async (id: string, fresh = false): Promise<TargetCheck> => {
    if (fresh || !cached || !cacheMs || Date.now() >= expires) {
      cached = snapshot(socket);
      expires = Date.now() + cacheMs;
    }
    const scan = await cached;
    if (!scan)
      return {
        kind: 'unavailable',
        reason: 'codex-identity-unknown',
        scanIssues: { listFailed: 1 },
      };
    for (const { address, ids, pid } of scan.screens) {
      const [thread] = ids;
      if (thread && ids.length === 1 && pid !== undefined)
        lastThread.set(address, { id: thread, pid });
    }
    const matches = scan.screens.filter((s) => s.ids.includes(id));
    const match = matches[0];
    if (matches.length > 1 || (match && match.ids.length !== 1))
      return { kind: 'unavailable', reason: 'codex-ambiguous' };
    if (!match) {
      const behindDialog = scan.screens.filter(
        ({ address, ids, status, pid }) =>
          status === 'blocked' &&
          ids.length === 0 &&
          lastThread.get(address)?.id === id &&
          lastThread.get(address)?.pid === pid,
      );
      const [dialog] = behindDialog;
      if (dialog && behindDialog.length === 1)
        return {
          kind: 'busy',
          address: dialog.address,
          turn: dialog.turn,
          status: 'blocked',
        };
    }
    if (!match?.status) {
      // Only a complete negative can start the stale-session expiry path.
      return Object.values(scan.issues).some(Boolean)
        ? {
            kind: 'unavailable',
            reason: 'codex-identity-unknown',
            scanIssues: scan.issues,
          }
        : { kind: 'unavailable', reason: 'codex-not-visible' };
    }
    const { address, status, turn } = match;
    return ['idle', 'done', 'error'].includes(status)
      ? { kind: 'ready', address, turn, codex: true }
      : {
          kind: 'busy',
          address,
          turn,
          status,
          ...(status === 'working' && { acceptsRunning: true, codex: true }),
        };
  };
}
