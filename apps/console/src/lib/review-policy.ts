import 'server-only';

import type { ReviewClaimPolicy } from '@agent-lcars/orchestrator';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

export const reviewPolicyControls = z.strictObject({
  automaticModelReviewsEnabled: z.boolean(),
  manualReviewLabelsEnabled: z.boolean(),
  automaticApprovalEnabled: z.boolean(),
});
const compatibleReviewModes = (policy: z.infer<typeof reviewPolicyControls>) =>
  !policy.automaticModelReviewsEnabled || !policy.automaticApprovalEnabled;
const incompatibleReviewModes =
  'Turn off automatic code reviews to enable automatic approval while paused.';

const storedPolicy = reviewPolicyControls
  .extend({
    revision: z.number().int().positive(),
    automaticReviewsEnabledSince: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().min(1),
  })
  .refine(compatibleReviewModes, incompatibleReviewModes);
export const reviewPolicyEdit = reviewPolicyControls
  .extend({
    revision: z.number().int().nonnegative(),
  })
  .refine(compatibleReviewModes, incompatibleReviewModes);

export interface EffectiveReviewPolicy extends z.infer<
  typeof reviewPolicyControls
> {
  revision: number;
  available: boolean;
  automaticReviewsEnabledSince: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export function initialReviewPolicy(): EffectiveReviewPolicy {
  return {
    available: true,
    revision: 0,
    automaticModelReviewsEnabled:
      process.env['AGENT_LCARS_CODE_REVIEWS_ENABLED'] === undefined ||
      process.env['AGENT_LCARS_CODE_REVIEWS_ENABLED'] === 'true',
    manualReviewLabelsEnabled:
      process.env['AGENT_LCARS_MANUAL_REVIEW_LABELS_ENABLED'] === 'true',
    automaticApprovalEnabled: false,
    automaticReviewsEnabledSince: null,
    updatedAt: null,
    updatedBy: null,
  };
}

let database: Firestore | undefined;
function document() {
  database ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  });
  return database.collection('console-settings').doc('review-policy');
}

function decode(data: unknown): EffectiveReviewPolicy {
  return data === undefined
    ? initialReviewPolicy()
    : { ...storedPolicy.parse(data), available: true };
}

export async function readEffectiveReviewPolicy(): Promise<EffectiveReviewPolicy> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Executor polls have a ten-second deadline. Leave time to claim ordinary
    // work if the policy read stalls. A late read cannot change any state.
    const snapshot = await Promise.race([
      document().get(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Policy read timed out')),
          2000,
        );
      }),
    ]);
    return decode(snapshot.data());
  } catch {
    return {
      available: false,
      revision: 0,
      automaticModelReviewsEnabled: false,
      manualReviewLabelsEnabled: false,
      automaticApprovalEnabled: false,
      automaticReviewsEnabledSince: null,
      updatedAt: null,
      updatedBy: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The claim policy for automatic reviews, or undefined when the effective
 * policy could not be read. Maintenance settles held reviews only on a read. */
export function reviewClaimPolicy(
  policy: EffectiveReviewPolicy,
): ReviewClaimPolicy | undefined {
  return policy.available
    ? {
        excludeReviews: !policy.automaticModelReviewsEnabled,
        allowOperatorReviewRequests: policy.manualReviewLabelsEnabled,
        automaticReviewsEnabledSince: policy.automaticReviewsEnabledSince,
      }
    : undefined;
}

export async function writeReviewPolicy(
  edit: z.infer<typeof reviewPolicyEdit>,
  actor: string,
) {
  const ref = document();
  return ref.firestore.runTransaction(async (tx) => {
    const before = decode((await tx.get(ref)).data());
    if (before.revision !== edit.revision)
      return { kind: 'conflict' as const, policy: before };
    const updatedAt = new Date().toISOString();
    const after = storedPolicy.parse({
      ...edit,
      revision: before.revision + 1,
      updatedAt,
      updatedBy: actor,
      automaticReviewsEnabledSince:
        edit.automaticModelReviewsEnabled &&
        !before.automaticModelReviewsEnabled
          ? updatedAt
          : before.automaticReviewsEnabledSince,
    });
    tx.set(ref, after);
    tx.create(ref.collection('revisions').doc(String(after.revision)), {
      before,
      after,
    });
    return { kind: 'saved' as const, policy: { ...after, available: true } };
  });
}
