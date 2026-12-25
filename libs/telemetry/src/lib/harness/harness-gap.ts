/**
 * A capability the harness does not offer. `gap` names the evidence: what was
 * checked and in which version. Record one instead of omitting the field, so
 * a missing mechanism is a decision someone can re-check on an upgrade.
 */
export interface HarnessGap {
  readonly gap: string;
}

export function isHarnessGap(value: unknown): value is HarnessGap {
  return (
    typeof value === 'object' &&
    value !== null &&
    'gap' in value &&
    typeof value.gap === 'string'
  );
}
