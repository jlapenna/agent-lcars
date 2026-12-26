import 'server-only';

import crypto from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import {
  changeCredentialOperation,
  codexRunSharesLogin,
  type CredentialMutation,
  type CredentialOperation,
  type CredentialWriteReceipt,
  decidedRun,
  type Decision,
  isRefusal,
  type Orchestrator,
  type OrchestratorStore,
  type Refusal,
  refused,
  reserveCredentialOperation,
  type Run,
} from '@agent-lcars/orchestrator';
import { ORPCError } from '@orpc/server';

import {
  type CodexAuthLease,
  type CodexAuthStore,
  CodexAuthStoreError,
  type CodexOwnedLease,
} from './codex-auth-store';

interface BrokerContext {
  store: OrchestratorStore;
  orchestrator: Orchestrator;
  codexAuth: CodexAuthStore;
  now: () => Date;
}

/** A healthy renewal/restore keeps its lease. If completion won before the
 * finish transaction, retain the reservation and resolve that exact lease first.
 * The proof sequence is captured before external reads or from the acknowledged
 * cleanup CAS, and checked in the final transaction. No unchecked read unlocks IO. */
async function releaseOwnedCodexLease(args: {
  context: BrokerContext;
  runId: string;
  claimFingerprint: string;
  operationId: string;
  mutationSequence: number;
  change: (
    next:
      | { kind: 'prepare'; mutation: CredentialMutation }
      | { kind: 'acknowledge'; mutationId: string },
  ) => Promise<Decision | Refusal>;
}): Promise<
  | { status: 'none' }
  | { status: 'refused'; refusal: Refusal }
  | { status: 'released'; acknowledged: Decision }
> {
  const lease = await args.context.codexAuth.readLease();
  if (
    lease?.runId !== args.runId ||
    lease.claimFingerprint !== args.claimFingerprint ||
    Date.parse(lease.expiresAt) <= args.context.now().getTime()
  )
    return { status: 'none' };
  const id = `${args.operationId}:${args.mutationSequence + 1}`;
  const prepared = await args.change({
    kind: 'prepare',
    mutation: {
      kind: 'lease-write',
      id,
      expectedGeneration: lease.generation,
      repository: lease.repository,
      expiresAt: '1970-01-01T00:00:00.000Z',
    },
  });
  if (isRefusal(prepared)) return { status: 'refused', refusal: prepared };
  const ownedLease: CodexOwnedLease = {
    ...lease,
    claimFingerprint: args.claimFingerprint,
  };
  try {
    await args.context.codexAuth.releaseLease(ownedLease, id);
  } catch (error) {
    if (error instanceof CodexAuthStoreError && error.kind !== 'unavailable')
      await args.change({ kind: 'acknowledge', mutationId: id });
    throw error;
  }
  const acknowledged = await args.change({
    kind: 'acknowledge',
    mutationId: id,
  });
  if (isRefusal(acknowledged))
    return { status: 'refused', refusal: acknowledged };
  return { status: 'released', acknowledged };
}

async function finishCredentialOperation(
  context: BrokerContext,
  runId: string,
  operationId: string,
  claimFingerprint: string,
  restored = false,
): Promise<Decision | Refusal> {
  const change = (
    next: Parameters<typeof changeCredentialOperation>[0]['change'],
  ) =>
    next.kind === 'finish'
      ? context.orchestrator.finishCredentialOperation({
          runId,
          operationId,
          claimFingerprint,
          now: () => context.now().toISOString(),
          ...(next.restored === undefined ? {} : { restored: next.restored }),
          ...(next.leaseRetiredAtSequence === undefined
            ? {}
            : { leaseRetiredAtSequence: next.leaseRetiredAtSequence }),
        })
      : context.store.transactRun({
          runId,
          decide: ({ task, run }) =>
            task === undefined || run === undefined
              ? refused('unknown-run')
              : changeCredentialOperation({
                  now: context.now().toISOString(),
                  task: task.task,
                  run,
                  id: operationId,
                  claimFingerprint,
                  change: next,
                }),
        });
  let leaseRetiredAtSequence: number | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const finished = await change({
      kind: 'finish',
      ...(restored ? { restored: true } : {}),
      ...(leaseRetiredAtSequence === undefined
        ? {}
        : { leaseRetiredAtSequence }),
    });
    if (
      !isRefusal(finished) ||
      finished.reason !== 'credential-operation-pending'
    )
      return finished;
    const current = await context.store.readRun(runId);
    const operation = current?.credentialOperation;
    if (
      operation?.id !== operationId ||
      operation.claimFingerprint !== claimFingerprint
    )
      return refused('not-claimant');
    if (
      operation.mutation !== undefined ||
      (operation.kind !== 'cleanup' &&
        current?.credentialPendingResult === undefined)
    )
      return finished;
    const released = await releaseOwnedCodexLease({
      context,
      runId,
      claimFingerprint,
      operationId: operation.id,
      mutationSequence: operation.mutationSequence,
      change,
    });
    if (released.status === 'refused') return released.refusal;
    if (released.status === 'released') {
      leaseRetiredAtSequence = decidedRun(released.acknowledged)
        .credentialOperation?.mutationSequence;
    } else {
      // Absent, expired, historical or foreign ownership cannot be this
      // operation's live lease. A concurrent later prepare invalidates this proof.
      leaseRetiredAtSequence = operation.mutationSequence;
    }
  }
  return refused('credential-operation-pending');
}

/** Serialized by the canonical Run, including across separate server processes.
 * External IO is always outside retryable Firestore transaction callbacks. */
class ReservedCodexOperation {
  readonly id: string;
  readonly claimFingerprint: string;
  private mutationSequence = 0;
  nextMutationId(): string {
    return `${this.id}:${++this.mutationSequence}`;
  }
  constructor(
    readonly context: BrokerContext,
    readonly run: Run,
    reserved?: CredentialOperation,
  ) {
    this.id = reserved?.id ?? crypto.randomUUID();
    this.mutationSequence = reserved?.mutationSequence ?? 0;
    this.claimFingerprint = run.queue?.tokenHash ?? '';
  }

  async begin(kind: CredentialOperation['kind']): Promise<Run> {
    const outcome = await this.context.store.transactRun({
      runId: this.run.runId,
      decide: ({ task, run }) =>
        task === undefined || run === undefined
          ? { refused: true, reason: 'unknown-run' }
          : reserveCredentialOperation({
              now: this.context.now().toISOString(),
              task: task.task,
              run,
              id: this.id,
              kind,
              claimFingerprint: this.claimFingerprint,
            }),
    });
    return this.accept(outcome);
  }

  private accept(outcome: Parameters<typeof isRefusal>[0]): Run {
    if (isRefusal(outcome)) {
      if (outcome.reason === 'credential-operation-pending') {
        throw new ORPCError('CONFLICT', {
          message: 'Credential operation pending recovery',
        });
      }
      throw new ORPCError('UNAUTHORIZED', { message: 'Run claim changed' });
    }
    return decidedRun(outcome);
  }

  private async change(
    change: Parameters<typeof changeCredentialOperation>[0]['change'],
  ): Promise<Run> {
    return this.accept(
      await this.context.store.transactRun({
        runId: this.run.runId,
        decide: ({ task, run }) =>
          task === undefined || run === undefined
            ? { refused: true, reason: 'unknown-run' }
            : changeCredentialOperation({
                now: this.context.now().toISOString(),
                task: task.task,
                run,
                id: this.id,
                claimFingerprint: this.claimFingerprint,
                change,
              }),
      }),
    );
  }

  async mutate(
    mutation: CredentialMutation,
    perform: () => Promise<unknown>,
    receipt?: CredentialWriteReceipt,
  ): Promise<void> {
    await this.change({ kind: 'prepare', mutation });
    try {
      await perform();
    } catch (error) {
      // Only definitive refusals can clear a prepared action. A network failure
      // may still commit later, so its reservation stays until durable fencing.
      if (
        error instanceof CodexAuthStoreError &&
        error.kind !== 'unavailable'
      ) {
        await this.change({ kind: 'acknowledge', mutationId: mutation.id });
      }
      throw error;
    }
    await this.change({
      kind: 'acknowledge',
      mutationId: mutation.id,
      ...(receipt === undefined ? {} : { receipt }),
    });
  }

  async finish(restored = false): Promise<Run> {
    return this.accept(
      await finishCredentialOperation(
        this.context,
        this.run.runId,
        this.id,
        this.claimFingerprint,
        restored,
      ),
    );
  }

  async finishIfResolved(): Promise<void> {
    const current = await this.context.store.readRun(this.run.runId);
    if (
      current?.credentialOperation?.id === this.id &&
      current.credentialOperation.mutation === undefined
    ) {
      await this.finish();
    }
  }

  owned(
    lease: CodexAuthLease | undefined,
    repository?: string,
  ): lease is CodexOwnedLease {
    return (
      lease?.runId === this.run.runId &&
      lease.claimFingerprint === this.claimFingerprint &&
      (repository === undefined || lease.repository === repository)
    );
  }

  async release(lease: CodexOwnedLease): Promise<void> {
    const id = this.nextMutationId();
    await this.mutate(
      {
        kind: 'lease-write',
        id,
        expectedGeneration: lease.generation,
        repository: lease.repository,
        expiresAt: '1970-01-01T00:00:00.000Z',
      },
      () => this.context.codexAuth.releaseLease(lease, id),
    );
  }

  async acquire(repository: string): Promise<CodexOwnedLease> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const lease = await this.context.codexAuth.readLease();
      if (
        this.owned(lease, repository) &&
        Date.parse(lease.expiresAt) > this.context.now().getTime()
      )
        return lease;
      if (
        lease !== undefined &&
        Date.parse(lease.expiresAt) > this.context.now().getTime()
      ) {
        throw new CodexAuthStoreError(
          'conflict',
          'Codex subscription authentication is already in use',
        );
      }
      const id = this.nextMutationId();
      const expectedGeneration = lease?.generation ?? '0';
      const input = {
        runId: this.run.runId,
        repository,
        expiresAt: this.run.leaseExpiresAt,
        claimFingerprint: this.claimFingerprint,
        operationId: id,
      };
      let acquired: CodexOwnedLease | undefined;
      try {
        await this.mutate(
          {
            kind: 'lease-write',
            id,
            expectedGeneration,
            repository,
            expiresAt: input.expiresAt,
          },
          async () => {
            acquired =
              lease === undefined
                ? await this.context.codexAuth.createLease(input)
                : await this.context.codexAuth.takeLease({
                    ...input,
                    expectedGeneration,
                  });
          },
        );
      } catch (error) {
        if (error instanceof CodexAuthStoreError && error.kind === 'conflict')
          continue;
        throw error;
      }
      if (this.owned(acquired, repository) && acquired.operationId === id)
        return acquired;
      throw new CodexAuthStoreError(
        'conflict',
        'Codex subscription lease changed concurrently',
      );
    }
    throw new CodexAuthStoreError(
      'conflict',
      'Codex subscription lease changed concurrently',
    );
  }
}

/** When the subscription login next refreshes: its access token's expiry.
 * Codex refreshes when that token expires (the lineage rotated every ~10
 * days, the token lifetime), so this is the only time a run can need the
 * single-use refresh token. Undefined when it cannot be read. */
export function codexRefreshDueAt(authBase64: string): string | undefined {
  try {
    const auth = JSON.parse(Buffer.from(authBase64, 'base64').toString('utf8'));
    const payload = String(auth?.tokens?.access_token ?? '').split('.')[1];
    if (!payload) return undefined;
    const exp = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    )?.exp;
    return typeof exp === 'number' && Number.isFinite(exp)
      ? new Date(exp * 1000).toISOString()
      : undefined;
  } catch {
    return undefined;
  }
}

/** True for a shared reader's copy (sharedReaderCopy), whose refresh token
 * is exactly the empty string. Such a copy can never become the lineage:
 * persisting it would brick every later run. */
export function isSharedReaderCopy(authBase64: string): boolean {
  try {
    const auth = JSON.parse(Buffer.from(authBase64, 'base64').toString('utf8'));
    return auth?.tokens?.refresh_token === '';
  } catch {
    return false;
  }
}

/** The copy a shared reader receives: identical except that the single-use
 * refresh token is removed, so no reader can rotate the lineage even if
 * Codex unexpectedly tried to refresh. */
function sharedReaderCopy(authBase64: string): {
  authBase64: string;
  sha256: string;
} {
  const auth = JSON.parse(Buffer.from(authBase64, 'base64').toString('utf8'));
  const copy = Buffer.from(
    JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: '' } }),
  );
  return {
    authBase64: copy.toString('base64'),
    sha256: crypto.createHash('sha256').update(copy).digest('hex'),
  };
}

/** Best effort: claim admission falls back to the exclusive ceiling when
 * this record is missing or stale, so a failed write is never unsafe. */
async function recordCodexWindow(
  context: BrokerContext,
  authBase64: string,
): Promise<string | undefined> {
  const refreshDueAt = codexRefreshDueAt(authBase64);
  if (refreshDueAt === undefined) return undefined;
  try {
    await context.store.recordCredentialWindow({
      pipeline: 'codex',
      refreshDueAt,
      observedAt: context.now().toISOString(),
    });
  } catch (error) {
    logger.warn(
      'agent-lcars: recording the Codex credential window failed: %s',
      error instanceof Error ? error.message : 'unknown error',
    );
  }
  return refreshDueAt;
}

/** One renewal result. Homelab alerts on `rejected` and `save_failed`
 * (docs/fleet-credentials.md, "Codex login renewal signal"). */
function recordCodexLoginOutcome(event: {
  outcome: 'renewed' | 'rejected' | 'save_failed';
  runId: string;
  restoredGeneration: string;
  refreshDueAt?: string;
}): void {
  logger.structured(
    event.outcome === 'renewed' ? 'info' : 'error',
    'LCARS Codex login renewal',
    { component: 'lcars-codex-login', ...event },
    { enrich: false },
  );
}

/** One event per maintenance sweep: when the recorded login expires. */
async function recordCodexLoginState(
  store: Pick<OrchestratorStore, 'readCredentialWindow'>,
): Promise<void> {
  try {
    const window = await store.readCredentialWindow('codex');
    logger.structured(
      'info',
      'LCARS Codex login state',
      {
        component: 'lcars-codex-login-state',
        refreshDueAt: window?.refreshDueAt ?? null,
      },
      { enrich: false },
    );
  } catch (error) {
    // No event is the signal: Homelab reports a missing state as unknown.
    logger.warn(
      'agent-lcars: reading the Codex credential window failed: %s',
      error instanceof Error ? error.message : 'unknown error',
    );
  }
}

function logUnresolved(runId: string): void {
  logger.error(
    'agent-lcars: credential operation for %s remains reserved pending generation fencing',
    runId,
  );
}

export async function restoreCodexCredential(
  context: BrokerContext,
  run: Run,
  repository: string,
) {
  const operation = new ReservedCodexOperation(context, run);
  await operation.begin('restore');
  let lease: CodexOwnedLease | undefined;
  try {
    // Shared reader: when the recorded window says the login cannot refresh
    // before any run started now could end, hand out a refresh-token-free
    // copy without the lease, so concurrent Codex runs need nothing
    // exclusive (#3392). The lineage itself is re-checked before use; with
    // no record, or inside the window, the exclusive lease applies as before.
    // Decided against the claim time, exactly as claim admission decided
    // whether to lift the Codex ceiling, so time spent between claim and
    // restore (placement, checkout) cannot change the answer.
    const claimedAt = run.queue?.claimedAt ?? context.now().toISOString();
    const outsideWindow = (dueAt: string | undefined) =>
      codexRunSharesLogin(dueAt, claimedAt);
    // A failed window read falls back to the exclusive lease, never fails.
    const recorded = await context.store
      .readCredentialWindow('codex')
      .catch(() => undefined);
    if (outsideWindow(recorded?.refreshDueAt)) {
      const current = await context.codexAuth.read();
      if (outsideWindow(await recordCodexWindow(context, current.authBase64))) {
        const finished = await operation.finish();
        if (finished.state === 'finished')
          throw new ORPCError('UNAUTHORIZED', {
            message: 'Run completed during credential restore',
          });
        logger.info(
          'agent-lcars: Codex credential restored for %s as a shared reader',
          run.runId,
        );
        return {
          ...sharedReaderCopy(current.authBase64),
          generation: current.generation,
        };
      }
    }
    lease = await operation.acquire(repository);
    const snapshot = await context.codexAuth.read();
    // Under the lease: record when this lineage next refreshes, so later
    // runs can share it outside that window.
    await recordCodexWindow(context, snapshot.authBase64);
    // Recovery may have fenced this operation while a read was in flight. Its
    // old caller then gets no credential response and cannot prepare more IO.
    const finished = await operation.finish(true);
    if (finished.state === 'finished')
      throw new ORPCError('UNAUTHORIZED', {
        message: 'Run completed during credential restore',
      });
    return {
      authBase64: snapshot.authBase64,
      generation: snapshot.generation,
      sha256: snapshot.sha256,
    };
  } catch (error) {
    const current = await context.store.readRun(run.runId);
    if (
      lease !== undefined &&
      current?.credentialOperation?.id === operation.id
    ) {
      try {
        await operation.release(lease);
      } catch {
        logUnresolved(run.runId);
      }
    }
    await operation.finishIfResolved();
    throw error;
  }
}

export async function renewCodexCredentialLease(
  context: BrokerContext,
  run: Run,
  renew: () => Promise<Run>,
): Promise<Run> {
  const operation = new ReservedCodexOperation(context, run);
  await operation.begin('renew');
  try {
    const renewed = await renew();
    const lease = await context.codexAuth.readLease();
    // Bootstrap heartbeat can precede credential restore. A different owner
    // grants no authority to modify its lease; no restore has happened here.
    if (
      !operation.owned(lease) &&
      renewed.credentialRestoredClaimFingerprint !== operation.claimFingerprint
    ) {
      return await operation.finish();
    }
    if (!operation.owned(lease))
      throw new CodexAuthStoreError(
        'conflict',
        'Codex subscription lease is not owned by this claim',
      );
    const id = operation.nextMutationId();
    const input = {
      runId: run.runId,
      repository: lease.repository,
      expiresAt: renewed.leaseExpiresAt,
      claimFingerprint: operation.claimFingerprint,
      operationId: id,
      expectedGeneration: lease.generation,
    };
    await operation.mutate(
      {
        kind: 'lease-write',
        id,
        expectedGeneration: lease.generation,
        repository: lease.repository,
        expiresAt: renewed.leaseExpiresAt,
      },
      () => context.codexAuth.takeLease(input),
    );
    return await operation.finish();
  } catch (error) {
    await operation.finishIfResolved();
    throw error;
  }
}

export async function releaseCodexCredentialLease(
  context: BrokerContext,
  run: Run,
): Promise<void> {
  // Completion callers hold the authenticated pre-settlement snapshot. The
  // canonical terminal transition may already have reserved cleanup; resume
  // that exact operation, without granting a replacement claim its authority.
  const currentRun = await context.store.readRun(run.runId);
  if (
    currentRun === undefined ||
    currentRun.queue?.tokenHash !== run.queue?.tokenHash
  )
    throw new ORPCError('UNAUTHORIZED', { message: 'Run claim changed' });
  const reserved =
    currentRun.credentialOperation?.kind === 'cleanup'
      ? currentRun.credentialOperation
      : undefined;
  const operation = new ReservedCodexOperation(context, currentRun, reserved);
  if (reserved === undefined) {
    await operation.begin('cleanup');
  } else {
    // Accepted completion already reserved this server operation atomically.
    // Resume its exact journal; never ask a retired worker to start new IO.
    const current = await context.store.readRun(run.runId);
    if (current?.credentialOperation === undefined) return;
    if (
      current.credentialOperation.id !== reserved.id ||
      current.credentialOperation.claimFingerprint !==
        operation.claimFingerprint
    )
      throw new ORPCError('UNAUTHORIZED', { message: 'Run claim changed' });
    if (current.credentialOperation.mutation !== undefined) {
      throw new ORPCError('CONFLICT', {
        message: 'Credential operation pending recovery',
      });
    }
  }
  try {
    // Finish owns the exact-sequence lease read/CAS/proof handshake. Do not
    // release once here and then repeat it while proving cleanup completion.
    await operation.finish();
  } catch (error) {
    await operation.finishIfResolved();
    throw error;
  }
}

export async function persistCodexCredential(
  context: BrokerContext,
  run: Run,
  repository: string,
  input: {
    generation: string;
    authBase64: string;
    restoredSha256: string;
    authFailure?: string;
  },
): Promise<{ status: 'skipped-burned' | 'unchanged' | 'updated' }> {
  // A canceled run saves inside the cleanup its cancellation reserved.
  const cleanup =
    run.state === 'canceled' ? run.credentialOperation : undefined;
  const operation = new ReservedCodexOperation(context, run, cleanup);
  const sha256 = crypto
    .createHash('sha256')
    .update(Buffer.from(input.authBase64, 'base64'))
    .digest('hex');
  const confirmedSave = (saved: Run) => {
    const receipt = saved.credentialWriteReceipt;
    return (
      input.authFailure === undefined &&
      receipt?.claimFingerprint === operation.claimFingerprint &&
      receipt.expectedGeneration === input.generation &&
      receipt.sha256 === sha256
    );
  };
  const recordSaveFailure = () => {
    if (
      input.authFailure === undefined &&
      sha256 !== input.restoredSha256 &&
      !isSharedReaderCopy(input.authBase64)
    )
      recordCodexLoginOutcome({
        outcome: 'save_failed',
        runId: run.runId,
        restoredGeneration: input.generation,
      });
  };
  // Before any reservation: a refused reservation must not hide the report.
  if (input.authFailure !== undefined)
    recordCodexLoginOutcome({
      outcome: 'rejected',
      runId: run.runId,
      restoredGeneration: input.generation,
    });
  let reserved = run;
  if (cleanup === undefined)
    try {
      reserved = await operation.begin('persist');
    } catch (error) {
      if (!confirmedSave(run)) recordSaveFailure();
      throw error;
    }
  let lease: CodexOwnedLease | undefined;
  let persisted = false;
  let result:
    { status: 'skipped-burned' | 'unchanged' | 'updated' } | undefined;
  let operationError: unknown;
  try {
    // Exact retry of a confirmed rotation: no new-generation rewrite and no
    // requirement to reacquire a credential lease already released by it.
    if (confirmedSave(reserved)) {
      persisted = true;
      result = { status: 'updated' };
    } else if (isSharedReaderCopy(input.authBase64)) {
      // A shared reader's refresh-token-free copy: it holds no lease and can
      // never replace the lineage, so there is nothing to persist.
      if (input.authFailure !== undefined)
        // The one signal that the shared-window assumption broke (a Codex
        // upgrade, an early server-side refresh, a revoked token).
        logger.error(
          'agent-lcars: Codex shared reader %s reported an auth failure: %s',
          run.runId,
          input.authFailure,
        );
      result = { status: 'unchanged' };
    } else {
      const currentLease = await context.codexAuth.readLease();
      if (
        !operation.owned(currentLease, repository) ||
        Date.parse(currentLease.expiresAt) <= context.now().getTime()
      ) {
        throw new CodexAuthStoreError(
          'conflict',
          'Codex subscription lease is not owned by this claim',
        );
      }
      lease = currentLease;
      if (input.authFailure !== undefined)
        result = { status: 'skipped-burned' };
      else if (sha256 === input.restoredSha256)
        result = { status: 'unchanged' };
      else {
        const id = operation.nextMutationId();
        const receipt = {
          operationId: id,
          claimFingerprint: operation.claimFingerprint,
          expectedGeneration: input.generation,
          sha256,
        };
        await operation.mutate(
          {
            kind: 'auth-write',
            id,
            expectedGeneration: input.generation,
            sha256,
          },
          () =>
            context.codexAuth.replace({
              expectedGeneration: input.generation,
              authBase64: input.authBase64,
              receipt,
            }),
          receipt,
        );
        persisted = true;
        result = { status: 'updated' };
        recordCodexLoginOutcome({
          outcome: 'renewed',
          runId: run.runId,
          restoredGeneration: input.generation,
          refreshDueAt: await recordCodexWindow(context, input.authBase64),
        });
      }
    }
  } catch (error) {
    operationError = error;
  }
  // An unresolved auth write cannot be followed by cleanup, since that would
  // let another owner rotate while the original request is still in flight.
  const current = await context.store.readRun(run.runId);
  // A write with no answer may still have landed: recovery settles it and
  // reports the result. A stored receipt proves it landed even though the
  // answer to recording that was lost.
  if (operationError !== undefined && !persisted) {
    if (current !== undefined && confirmedSave(current))
      recordCodexLoginOutcome({
        outcome: 'renewed',
        runId: run.runId,
        restoredGeneration: input.generation,
        refreshDueAt: await recordCodexWindow(context, input.authBase64),
      });
    else if (current?.credentialOperation?.mutation?.kind !== 'auth-write')
      recordSaveFailure();
  }
  if (
    lease !== undefined &&
    current?.credentialOperation?.id === operation.id &&
    current.credentialOperation.mutation === undefined
  ) {
    try {
      await operation.release(lease);
    } catch (error) {
      if (persisted || operationError !== undefined) logUnresolved(run.runId);
      else operationError = error;
    }
  }
  await operation.finishIfResolved();
  if (operationError !== undefined) throw operationError;
  if (result === undefined)
    throw new CodexAuthStoreError(
      'unavailable',
      'Credential operation remains unresolved',
    );
  return result;
}

/** Bounded maintenance rotation. Scheduling only chooses when to attempt a
 * durable barrier; no elapsed time authorizes removing an unresolved action. */
export async function recoverCodexCredentialOperations(
  context: BrokerContext,
): Promise<{ recovered: string[]; unresolved: string[] }> {
  await recordCodexLoginState(context.store);
  const now = context.now().toISOString();
  const runs = await context.store.listCredentialOperations({ now, limit: 30 });
  const recovered: string[] = [],
    unresolved: string[] = [];
  for (const run of runs) {
    const operation = run.credentialOperation;
    if (operation === undefined) continue;
    const change = async (
      next: Parameters<typeof changeCredentialOperation>[0]['change'],
    ) =>
      context.store.transactRun({
        runId: run.runId,
        decide: ({ task, run: current }) =>
          task === undefined || current === undefined
            ? { refused: true, reason: 'unknown-run' }
            : changeCredentialOperation({
                now,
                task: task.task,
                run: current,
                id: operation.id,
                claimFingerprint: operation.claimFingerprint,
                change: next,
              }),
      });
    try {
      // Rotate this candidate before external IO so a persistent failure does
      // not monopolize the oldest bounded page on every five-minute tick.
      if (isRefusal(await change({ kind: 'retry-recovery' }))) continue;
      if (operation.mutation !== undefined) {
        const fenced = await context.codexAuth.fenceMutation({
          runId: run.runId,
          operation,
          mutation: operation.mutation,
        });
        if (
          isRefusal(
            await change({
              kind: 'acknowledge',
              mutationId: operation.mutation.id,
              ...(fenced.receipt === undefined
                ? {}
                : { receipt: fenced.receipt }),
            }),
          )
        )
          continue;
        if (operation.mutation.kind === 'auth-write')
          recordCodexLoginOutcome({
            outcome: fenced.receipt === undefined ? 'save_failed' : 'renewed',
            runId: run.runId,
            restoredGeneration: operation.mutation.expectedGeneration,
            // The reservation is still held, so this is the login it saved.
            refreshDueAt:
              fenced.receipt === undefined
                ? undefined
                : await context.codexAuth.read().then(
                    (saved) => recordCodexWindow(context, saved.authBase64),
                    () => undefined,
                  ),
          });
      }
      const current = await context.store.readRun(run.runId);
      if (current?.credentialOperation?.id !== operation.id) continue;
      // A completed persistence/failed first restore must not leave a ghost
      // credential lease blocking the next owner. Renewals keep their live
      // lease unless a completion has already been durably accepted.
      if (
        operation.kind === 'persist' ||
        operation.kind === 'cleanup' ||
        current.credentialPendingResult !== undefined ||
        (operation.kind === 'restore' &&
          current.credentialRestoredClaimFingerprint !==
            operation.claimFingerprint)
      ) {
        const released = await releaseOwnedCodexLease({
          context,
          runId: run.runId,
          claimFingerprint: operation.claimFingerprint,
          operationId: operation.id,
          mutationSequence: current.credentialOperation.mutationSequence,
          change,
        });
        if (released.status === 'refused') continue;
      }
      if (
        !isRefusal(
          await finishCredentialOperation(
            context,
            run.runId,
            operation.id,
            operation.claimFingerprint,
          ),
        )
      )
        recovered.push(run.runId);
    } catch {
      unresolved.push(run.runId);
      logUnresolved(run.runId);
    }
  }
  return { recovered, unresolved };
}
