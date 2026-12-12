export const MODEL_REVIEW_DISABLED_MESSAGE = 'LCARS model reviews are disabled';

export function modelReviewDisabled(mode: string | undefined): boolean {
  return (
    mode === 'review' &&
    process.env['AGENT_LCARS_MODEL_REVIEWS_ENABLED'] === 'false'
  );
}

export function manualReviewLabelsEnabled(): boolean {
  return process.env['AGENT_LCARS_MANUAL_REVIEW_LABELS_ENABLED'] === 'true';
}
