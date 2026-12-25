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
/** What the Console accepts. Older host agents also report a finished turn as
 * `waiting`. It needs nobody and is never listed, but it is stored, so a late
 * report of the dialog before it still reads as older. */
export const sessionAttentionSchema = z.enum([
  ...SESSION_ATTENTION_STATES,
  'waiting',
]);
export type AcceptedSessionAttention = z.infer<typeof sessionAttentionSchema>;
/** The address herdr-core gives one of its own terminals (`t36`), as
 * telemetry's `isHerdrPaneId` accepts it. */
export const sessionAttentionTerminalSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
