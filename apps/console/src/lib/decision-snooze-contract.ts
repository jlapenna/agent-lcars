import {
  inboxItemKeySchema,
  inboxSignatureSchema,
  snoozeMinutesSchema,
} from '@agent-lcars/work';
import { z } from 'zod';

export {
  MAX_DECISION_SNOOZES,
  SNOOZE_DURATIONS,
} from './decision-snooze-values';

export const decisionSnoozeAnchorSchema = z.strictObject({
  anchor: inboxItemKeySchema,
  signature: inboxSignatureSchema,
});
export const snoozeDecisionSchema = decisionSnoozeAnchorSchema.extend({
  minutes: snoozeMinutesSchema,
});
export const decisionSnoozeSchema = z.strictObject({
  signature: z.string().min(1).max(1024),
  snoozedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type DecisionSnooze = z.infer<typeof decisionSnoozeSchema>;
export type DecisionSnoozes = Record<string, DecisionSnooze>;
export type SnoozeDecisionInput = z.infer<typeof snoozeDecisionSchema>;
export type DecisionSnoozeAnchor = z.infer<typeof decisionSnoozeAnchorSchema>;
export type DecisionSnoozeResult =
  { ok: true; entries: DecisionSnoozes } | { ok: false; error: string };

export function activeDecisionSnoozes(
  raw: unknown,
  now: number,
): DecisionSnoozes {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).flatMap(([anchor, value]) => {
      const entry = decisionSnoozeSchema.safeParse(value);
      return decisionSnoozeAnchorSchema.shape.anchor.safeParse(anchor)
        .success &&
        entry.success &&
        Date.parse(entry.data.expiresAt) > now
        ? [[anchor, entry.data]]
        : [];
    }),
  );
}
