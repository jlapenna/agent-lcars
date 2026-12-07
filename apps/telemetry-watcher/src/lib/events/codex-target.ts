import { isHerdrPaneId } from '@agent-lcars/telemetry';

import { callHerdrCore, listHerdrCoreTerminals } from '../hook/herdr-pane';
import type { TargetCheck } from './terminal-target';

export const codexThreadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

// Only the configured TUI status line identifies the visible thread. A UUID
// in scrollback, a prompt, or the shared app-server environment does not.
export function visibleCodexThread(screen: string): string | undefined {
  const lines = screen.trimEnd().split('\n');
  const last = lines.at(-1) ?? '';
  if (!/^\s*(?:← for agents\b|\? for shortcuts\b)/u.test(last))
    return undefined;
  const footer = lines.at(-2);
  if (!footer?.startsWith('  ')) return undefined;
  const ids = footer
    .trim()
    .split(' · ')
    .filter((part) => codexThreadId.test(part));
  return ids.length === 1 ? ids[0] : undefined;
}

interface VisibleThread {
  id: string;
  address: string;
  status: string;
  turn: number;
}

/** A reporter tick checks many sessions. Share a short-lived snapshot of
 * thread IDs and status, never the terminal text. */
export function codexTerminalTargets(socket: string) {
  let cached: Promise<VisibleThread[] | undefined> | undefined;
  let expires = 0;
  async function snapshot(): Promise<VisibleThread[] | undefined> {
    const list = await listHerdrCoreTerminals(socket);
    if (!list.ok || !Array.isArray(list.terminals)) return undefined;
    const entries = await Promise.all(
      list.terminals.map(
        async (t: {
          state?: string;
          address?: string;
          status?: { app?: string; state?: string };
          turn?: number;
        }): Promise<VisibleThread | undefined | false> => {
          if (
            t?.state !== 'live' ||
            t.status?.app !== 'codex' ||
            typeof t.address !== 'string' ||
            !isHerdrPaneId(t.address)
          )
            return undefined;
          const read = await callHerdrCore(socket, 'terminal.read', {
            terminal: t.address,
            lines: 0,
          });
          if (!read.ok) return false;
          const screen = read.result as {
            text?: unknown;
            how?: string;
            complete?: boolean;
          } | null;
          if (
            screen?.how !== 'screen' ||
            !screen.complete ||
            typeof screen.text !== 'string'
          )
            return false;
          const id = visibleCodexThread(screen.text);
          return id && t.status.state
            ? {
                id,
                address: t.address,
                status: t.status.state,
                turn: t.turn ?? 0,
              }
            : false;
        },
      ),
    );
    if (entries.includes(false)) return undefined;
    return entries.filter((e): e is VisibleThread => !!e);
  }
  return async (id: string): Promise<TargetCheck> => {
    if (!cached || Date.now() >= expires) {
      cached = snapshot();
      expires = Date.now() + 1_000;
    }
    const matches = (await cached)?.filter((t) => t.id === id);
    const match = matches?.[0];
    if (!match || matches?.length !== 1)
      return {
        kind: 'unavailable',
        reason: !matches
          ? 'codex-identity-unknown'
          : matches.length
            ? 'codex-ambiguous'
            : 'codex-not-visible',
      };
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
