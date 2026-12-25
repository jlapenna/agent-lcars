import { z } from 'zod';

/**
 * What a workstation session needs from its operator, as its own host
 * reports it (docs/lifecycle-systems.md, "Session attention"):
 *
 * - `blocked`: its terminal shows an approval or question dialog.
 * - `none`: no dialog; a host reports it to clear what it reported before.
 *   A session at its prompt needs nobody.
 */
export const SESSION_ATTENTION_STATES = ['blocked', 'none'] as const;
export type SessionAttention = (typeof SESSION_ATTENTION_STATES)[number];
/** Older host agents report a finished turn as `waiting`, which needs
 * nobody: it reads as `none`, so it also clears a dialog that came before. */
export const sessionAttentionSchema = z
  .enum([...SESSION_ATTENTION_STATES, 'waiting'])
  .transform((state): SessionAttention =>
    state === 'waiting' ? 'none' : state,
  );
/** The address herdr-core gives one of its own terminals (`t36`), as
 * telemetry's `isHerdrPaneId` accepts it. */
export const sessionAttentionTerminalSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
