import { z } from 'zod';

/**
 * What a workstation session needs from its operator, as its own host
 * reports it (docs/lifecycle-systems.md, "Session attention"):
 *
 * - `blocked`: its terminal shows an approval or question dialog.
 * - `waiting`: it finished or failed a turn and nobody has looked at it.
 * - `none`: neither; a host reports it to clear what it reported before.
 */
export const SESSION_ATTENTION_STATES = ['blocked', 'waiting', 'none'] as const;
export const sessionAttentionSchema = z.enum(SESSION_ATTENTION_STATES);
export type SessionAttention = z.infer<typeof sessionAttentionSchema>;
/** The address herdr-core gives one of its own terminals (`t36`), as
 * telemetry's `isHerdrPaneId` accepts it. */
export const sessionAttentionTerminalSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
/** An attention the Console lists; `none` is the absence of one. */
export type SessionAttentionNeed = Exclude<SessionAttention, 'none'>;
