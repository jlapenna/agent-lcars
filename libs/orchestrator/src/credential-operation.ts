import { type Decision, type Refusal, refused, reportResult } from './decide';
import {
  RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP,
  usesCodexCredentials,
} from './model';
import {
  type CredentialMutation,
  type CredentialOperation,
  type CredentialWriteReceipt,
  isClaimant,
  isLive,
  recoveryDeadlineElapsed,
  type Run,
  type Task,
} from './model';

/** This schedules reconciliation, never grants timeout-based unlock. */
export const CREDENTIAL_RECOVERY_DELAY_MS = 5 * 60_000;
export function credentialRecoverAfter(now: string): string {
  return new Date(Date.parse(now) + CREDENTIAL_RECOVERY_DELAY_MS).toISOString();
}

/** A canceled run may save the login it restored once, inside the lease cleanup
 * its cancellation reserved (docs/fleet-credentials.md, "Shared Codex lease").
 * Finishing that cleanup removes the reservation and so ends this. */
export function canceledRunMaySaveCredential(run: Run, now: string): boolean {
  const cleanup = run.credentialOperation;
  return (
    run.state === 'canceled' &&
    usesCodexCredentials(run) &&
    cleanup?.kind === 'cleanup' &&
    isClaimant(run, cleanup.claimFingerprint) &&
    run.credentialRestoredClaimFingerprint === cleanup.claimFingerprint &&
    now < credentialRecoverAfter(cleanup.startedAt)
  );
}

export function reserveCredentialOperation(input: {
  now: string;
  task: Task;
  run: Run;
  claimFingerprint: string;
  id: string;
  kind: CredentialOperation['kind'];
}): Decision | Refusal {
  const { run, task, now } = input;
  if (!usesCodexCredentials(run) || !isClaimant(run, input.claimFingerprint))
    return refused('not-claimant');
  if (run.credentialOperation !== undefined)
    return refused('credential-operation-pending');
  if (input.kind !== 'cleanup') {
    if (!isLive(run.state)) return refused('run-not-live');
    if (task.activeRunId !== run.runId || recoveryDeadlineElapsed(run, now)) {
      return refused('stale-lease');
    }
  }
  return {
    task,
    run: {
      ...run,
      credentialOperation: {
        id: input.id,
        kind: input.kind,
        claimFingerprint: input.claimFingerprint,
        startedAt: now,
        mutationSequence: 0,
        recoverAfter: credentialRecoverAfter(now),
      },
      updatedAt: now,
    },
    outbox: [],
  };
}

/** Only this exact reserved operation can prepare/acknowledge its CAS. A
 * recovered caller cannot continue IO after its reservation is removed. */
export function changeCredentialOperation(input: {
  now: string;
  task: Task;
  run: Run;
  id: string;
  claimFingerprint: string;
  change:
    | { kind: 'prepare'; mutation: CredentialMutation }
    | {
        kind: 'acknowledge';
        mutationId: string;
        receipt?: CredentialWriteReceipt;
      }
    | { kind: 'retry-recovery' }
    | {
        kind: 'finish';
        restored?: boolean;
        /** Server proof of lease retirement/absence at this exact IO sequence. */
        leaseRetiredAtSequence?: number;
      };
}): Decision | Refusal {
  const { run, task, now, change } = input;
  const op = run.credentialOperation;
  if (
    op?.id !== input.id ||
    op.claimFingerprint !== input.claimFingerprint ||
    !isClaimant(run, input.claimFingerprint)
  ) {
    return refused('not-claimant');
  }
  if (
    change.kind === 'prepare' &&
    (change.mutation.id !== `${op.id}:${op.mutationSequence + 1}` ||
      op.mutationSequence >= 100)
  )
    return refused('not-claimant');
  if (change.kind === 'prepare' && op.mutation !== undefined)
    return refused('credential-operation-pending');
  if (change.kind === 'acknowledge' && op.mutation?.id !== change.mutationId)
    return refused('not-claimant');
  if (change.kind === 'finish' && op.mutation !== undefined)
    return refused('credential-operation-pending');
  // Terminal cleanup debt and a completion accepted during external IO both
  // require positive lease resolution for this exact IO sequence. Any later
  // prepare invalidates an earlier read/CAS proof; failed reads cannot unlock.
  if (
    change.kind === 'finish' &&
    (op.kind === 'cleanup' || run.credentialPendingResult !== undefined) &&
    change.leaseRetiredAtSequence !== op.mutationSequence
  )
    return refused('credential-operation-pending');
  const { credentialOperation: _previous, ...withoutOperation } = run;
  const { mutation: _mutation, ...withoutMutation } = op;
  const next: Run =
    change.kind === 'finish'
      ? withoutOperation
      : {
          ...run,
          credentialOperation:
            change.kind === 'prepare'
              ? {
                  ...op,
                  mutation: change.mutation,
                  mutationSequence: op.mutationSequence + 1,
                }
              : change.kind === 'acknowledge'
                ? withoutMutation
                : { ...op, recoverAfter: credentialRecoverAfter(now) },
        };
  // An executor-loss event is already physical-exit evidence. Recipes and
  // dependency waits keep the original claim until its exact credential
  // cleanup is proven, then retire it without another exit callback.
  if (
    change.kind === 'finish' &&
    op.kind === 'cleanup' &&
    (next.pipeline === 'goose' ||
      Boolean(next.params?.['jobOccurrence']) ||
      next.result?.dependencyWorkId !== undefined) &&
    !isLive(next.state) &&
    next.events.at(-1)?.by === 'executor' &&
    (next.state === 'lost' ||
      next.events.at(-1)?.note === RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP) &&
    next.queue?.state === 'claimed'
  ) {
    next.queue = { ...next.queue, state: 'retired' };
  }
  if (change.kind === 'acknowledge' && change.receipt !== undefined)
    next.credentialWriteReceipt = change.receipt;
  if (change.kind === 'finish' && change.restored === true)
    next.credentialRestoredClaimFingerprint = input.claimFingerprint;
  if (change.kind === 'finish' && next.credentialPendingResult !== undefined) {
    return reportResult({
      now,
      task,
      run: next,
      claimFingerprint: next.credentialPendingResult.claimFingerprint,
      result: next.credentialPendingResult.result,
    });
  }
  return { task, run: { ...next, updatedAt: now }, outbox: [] };
}
