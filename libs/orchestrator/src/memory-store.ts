import {
  claimQueuedRun,
  type Decision,
  isRefusal,
  type Refusal,
  releaseQueuedClaim,
} from './decide';
import { itemStateEventOutbox, taskDerivedFrom } from './item-state';
import {
  type LifecycleMetricRead,
  type LifecycleMetricRecords,
  validateLifecycleMetricRead,
} from './lifecycle-metrics';
import type {
  GithubAnchorMergeEvidence,
  GithubAnchorProjection,
  LeasedOutboxEntry,
  OutboxEntry,
  OutboxSettlement,
  RequestSource,
  Run,
  RunMessageOverflow,
  Task,
  TaskDerived,
  TaskId,
  WorkRevision,
} from './model';
import {
  byOutboxClaimFairness,
  GITHUB_ANCHOR_MERGE_EVIDENCE_FIELDS,
  githubAnchorMergeEvidenceSchema,
  githubAnchorProjectionSchema,
  initialQueue,
  isLive,
  isWorkAnchor,
  queueOrderAt,
  requestHistoryKey,
  retireOutboxEntry,
  reviewRunAllowed,
  runRecoveryDeadline,
  settleOutboxEntry,
  taskKey,
  wakeOutboxEntry,
} from './model';
import {
  endCapacityStreak,
  mergeProviderCooldown,
  type ProviderCooldown,
  providerCooldownForRun,
  type ProviderCooldownRecord,
  providerIsCoolingDown,
} from './provider-cooldown';
import { retainsPhysicalClaim } from './provider-routing';
import {
  claimPeers,
  projectQueueAdmissionStatus,
  type ProviderCredentialWindow,
} from './queue-admission-status';
import { joinRunMessage } from './run-message';
import {
  type OpenGithubAnchorProjectionCursor,
  type OpenGithubAnchorProjectionPage,
  type OrchestratorStore,
  type ProposalDocument,
  type ProposalEdit,
  queuePriorityTurnAfter,
  type RequestBinding,
  type RequestTransactionState,
  type RunListCursor,
  type RunRef,
  type RunTransactionState,
  selectFairQueuedRun,
  StoreConflict,
  type TaskListCursor,
  type TaskSortKey,
  type VersionedTask,
  type WorkflowChild,
  type WorkflowDocument,
  type WorkflowTransaction,
} from './store';

/** Reference implementation; also the test double. */
export class MemoryStore implements OrchestratorStore {
  readonly #issueSnapshots = new Map<string, TrackerIssue>();

  async readIssueSnapshot(id: string): Promise<TrackerIssue | undefined> {
    return structuredClone(this.#issueSnapshots.get(id));
  }

  async readIssueSnapshots(
    ids: readonly string[],
  ): Promise<Map<string, TrackerIssue>> {
    const snapshots = new Map<string, TrackerIssue>();
    for (const id of ids) {
      const issue = this.#issueSnapshots.get(id);
      if (issue !== undefined) snapshots.set(id, structuredClone(issue));
    }
    return snapshots;
  }

  readonly #trackerIssues = new Map<string, TrackerIssueProjection>();

  async readTrackerIssue(
    reference: IssueReference,
  ): Promise<TrackerIssueProjection | undefined> {
    return structuredClone(this.#trackerIssues.get(issueSourceKey(reference)));
  }

  async writeTrackerIssue(input: TrackerIssueProjection): Promise<void> {
    const projection = trackerIssueProjectionSchema.parse(input);
    const key = issueSourceKey(projection.issue.reference);
    const previous = this.#trackerIssues.get(key);
    if (
      previous === undefined ||
      Date.parse(projection.issue.updatedAt) >
        Date.parse(previous.issue.updatedAt)
    )
      this.#trackerIssues.set(key, structuredClone(projection));
  }

  async listTrackerIssues(input: {
    limit: number;
    cursor?: string;
  }): Promise<{ issues: TrackerIssueProjection[]; nextCursor?: string }> {
    const entries = [...this.#trackerIssues.entries()]
      .sort(([a], [b]) =>
        encodeURIComponent(a) < encodeURIComponent(b)
          ? -1
          : encodeURIComponent(a) > encodeURIComponent(b)
            ? 1
            : 0,
      )
      .filter(
        ([key]) =>
          input.cursor === undefined ||
          encodeURIComponent(key) > encodeURIComponent(input.cursor),
      );
    const page = entries.slice(0, input.limit);
    return {
      issues: structuredClone(page.map(([, issue]) => issue)),
      ...(entries.length > page.length ? { nextCursor: page.at(-1)?.[0] } : {}),
    };
  }
  readonly #proposals = new Map<string, ProposalDocument>();
  async readProposal(id: string) {
    return structuredClone(this.#proposals.get(id));
  }
  async openProposals(owner: string) {
    return [...this.#proposals.values()]
      .filter((p) => p.owner === owner && !p.approved)
      .map(({ id, repo, title, updatedAt }) => ({
        id,
        repo,
        title,
        updatedAt,
      }));
  }
  async editProposal(input: ProposalEdit) {
    const next = input.decide(structuredClone(this.#proposals.get(input.id)));
    this.#proposals.set(input.id, structuredClone(next));
    return next;
  }
  readonly #workflows = new Map<string, WorkflowDocument>();
  async readWorkflow(id: string) {
    return structuredClone(this.#workflows.get(id));
  }
  async recentWorkflows(owner: string | { scheduled: true }) {
    return structuredClone(
      [...this.#workflows.values()]
        .filter((w) =>
          typeof owner === 'string'
            ? w.owner === owner
            : Boolean(w.sourceJobWorkId),
        )
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, 50),
    );
  }
  async activeWorkflowIds(workId?: string) {
    return [...this.#workflows.values()]
      .filter((w) => w.active && (!workId || w.workIds.includes(workId)))
      .map((w) => w.id);
  }
  async transactWorkflow(input: WorkflowTransaction) {
    const current = structuredClone(this.#workflows.get(input.id));
    const children = new Map<string, WorkflowChild>();
    for (const workId of current?.workIds ?? input.linkedIds) {
      const key = taskKey({ workId });
      const item = this.#tasks.get(key);
      if (!item) continue;
      const latest = this.#runs.get(key + '/r' + item.task.runCount);
      if (!latest) throw new Error('Missing workflow run');
      children.set(workId, structuredClone({ ...item, latest }));
    }
    const draft = input.proposalId
      ? this.#proposals.get(input.proposalId)
      : undefined;
    const change = input.decide(current, children, structuredClone(draft));
    if (!change) return current;
    const writes = change.decisions.map((decision) => {
      const anchor = decision.task.task;
      if (!isWorkAnchor(anchor)) throw new Error('Expected native work');
      const expectedRevision = children.get(anchor.workId)?.revision;
      if (this.#tasks.get(taskKey(anchor))?.revision !== expectedRevision)
        throw new StoreConflict(anchor);
      return { decision, expectedRevision };
    });
    for (const write of writes) this.#apply(write);
    if (draft) this.#proposals.set(draft.id, { ...draft, approved: true });
    this.#workflows.set(input.id, structuredClone(change.document));
    return change.document;
  }

  readonly #tasks = new Map<string, VersionedTask>();
  readonly #providerCooldowns = new Map<string, ProviderCooldownRecord>();
  readonly #credentialWindows = new Map<string, ProviderCredentialWindow>();
  readonly #priorityPositions = new Map<string, number>();
  readonly #runs = new Map<string, Run>();
  readonly #runMessageChunks = new Map<string, string>();
  readonly #runEvidence = new Map<string, RunEvidence>();
  readonly #sourceWorkIds = new Map<string, string>();
  readonly #sourceRevisions = new Map<string, WorkRevision>();
  readonly #requestRuns = new Map<string, string>();
  readonly #requestBindings = new Map<
    string,
    { canonicalRequestId: string; firstSourceRequestId: string }
  >();
  readonly #outbox = new Map<string, OutboxEntry>();
  readonly #githubAnchorProjections = new Map<
    string,
    { projection?: GithubAnchorProjection; refreshGeneration: number }
  >();

  async readTask(id: TaskId): Promise<VersionedTask | undefined> {
    return structuredClone(this.#tasks.get(taskKey(id)));
  }

  async readTasks(ids: readonly TaskId[]): Promise<Map<string, VersionedTask>> {
    const found = new Map<string, VersionedTask>();
    for (const id of ids) {
      const key = taskKey(id);
      const versioned = this.#tasks.get(key);
      if (versioned !== undefined && !found.has(key))
        found.set(key, structuredClone(versioned));
    }
    return found;
  }

  async readLifecycleMetricRecords(
    input: LifecycleMetricRead,
  ): Promise<LifecycleMetricRecords> {
    validateLifecycleMetricRead(input);
    const runs = [...this.#runs.values()];
    return structuredClone({
      recentRuns: runs.filter(
        (run) => run.updatedAt >= input.since && run.updatedAt <= input.until,
      ),
      liveRuns: runs.filter((run) => isLive(run.state)),
      outstandingOutbox: [...this.#outbox.values()].filter(
        (entry) => entry.state !== 'done',
      ),
      complete: true,
    });
  }

  async readSourceWorkId(sourceKey: string): Promise<string | undefined> {
    return this.#sourceWorkIds.get(sourceKey);
  }

  async resolveSourceWorkId(
    sourceKey: string,
    candidateWorkId: string,
  ): Promise<string> {
    const id = this.#sourceWorkIds.get(sourceKey) ?? candidateWorkId;
    this.#sourceWorkIds.set(sourceKey, id);
    return id;
  }

  async writeRunMessage(input: {
    runId: string;
    overflow: RunMessageOverflow;
    chunks: readonly string[];
  }): Promise<void> {
    input.chunks.forEach((chunk, index) =>
      this.#runMessageChunks.set(
        `${input.runId}\0${input.overflow.sha256}\0${index}`,
        chunk,
      ),
    );
  }

  async readRunMessage(input: {
    runId: string;
    overflow: RunMessageOverflow;
  }): Promise<string | undefined> {
    return joinRunMessage(
      input.overflow,
      Array.from({ length: input.overflow.chunks }, (_, index) =>
        this.#runMessageChunks.get(
          `${input.runId}\0${input.overflow.sha256}\0${index}`,
        ),
      ),
    );
  }

  async writeRunEvidence(input: {
    runId: string;
    claimFingerprint: string;
    evidence: RunEvidence;
  }): Promise<boolean> {
    const key = `${input.runId}\0${input.claimFingerprint}`;
    if (this.#runEvidence.has(key)) return false;
    this.#runEvidence.set(key, plainRunEvidence(input.evidence));
    return true;
  }

  async readRunEvidence(
    runs: readonly Pick<Run, 'runId' | 'queue'>[],
  ): Promise<Map<string, RunEvidence>> {
    const found = new Map<string, RunEvidence>();
    for (const run of runs) {
      const claim = run.queue?.tokenHash;
      if (claim === undefined) continue;
      const evidence = runEvidenceSchema.safeParse(
        this.#runEvidence.get(`${run.runId}\0${claim}`),
      );
      if (evidence.success)
        found.set(run.runId, plainRunEvidence(evidence.data));
    }
    return found;
  }

  async readRun(runId: string): Promise<Run | undefined> {
    return structuredClone(this.#runs.get(runId));
  }

  async readRunWithTask(
    runId: string,
  ): Promise<{ run: Run; task: Task | undefined } | undefined> {
    const run = this.#runs.get(runId);
    if (run === undefined) return undefined;
    const task = this.#tasks.get(taskKey(run.task))?.task;
    return structuredClone({ run, task });
  }

  readonly #refusedApprovalLabels = new Set<string>();
  readonly #pausedApprovals = new Map<string, number | null>();

  async claimPausedApproval(id: TaskId, head: string): Promise<boolean> {
    const key = taskKey(id);
    const claim = key + '/' + head;
    if (
      this.#tasks.get(key)?.task.activeRunId ||
      this.#pausedApprovals.has(claim)
    )
      return false;
    this.#pausedApprovals.set(claim, null);
    return true;
  }

  async pendingPausedApproval(id: TaskId, head: string): Promise<boolean> {
    return this.#pausedApprovals.get(taskKey(id) + '/' + head) === null;
  }

  async finishPausedApproval(
    id: TaskId,
    head: string,
    reviewId?: number,
  ): Promise<void> {
    const claim = taskKey(id) + '/' + head;
    if (reviewId === undefined) this.#pausedApprovals.delete(claim);
    else this.#pausedApprovals.set(claim, reviewId);
  }

  async readActiveRun(id: TaskId): Promise<Run | undefined> {
    const active = this.#tasks.get(taskKey(id))?.task.activeRunId;
    return active === undefined
      ? undefined
      : structuredClone(this.#runs.get(active));
  }

  async listRuns(id: TaskId): Promise<Run[]> {
    const key = taskKey(id);
    return structuredClone(
      [...this.#runs.values()].filter((run) => taskKey(run.task) === key),
    );
  }

  async listRunsForTasks(ids: readonly TaskId[]): Promise<Map<string, Run[]>> {
    const runs = new Map<string, Run[]>();
    for (const id of ids) {
      const key = taskKey(id);
      if (runs.has(key)) continue;
      runs.set(
        key,
        [...this.#runs.values()]
          .filter((run) => taskKey(run.task) === key)
          .map((run) => structuredClone(run)),
      );
    }
    return runs;
  }

  async refreshTaskDerived(id: TaskId): Promise<boolean> {
    const key = taskKey(id);
    const current = this.#tasks.get(key);
    if (current === undefined) return false;
    this.#tasks.set(key, {
      ...current,
      derived: taskDerivedFrom(
        current.task,
        [...this.#runs.values()].filter((run) => taskKey(run.task) === key),
      ),
    });
    return true;
  }

  async listRunRefsWithSummary(
    summary: string,
    since: string,
  ): Promise<RunRef[]> {
    return [...this.#runs.values()]
      .filter(
        (run) => run.result?.summary === summary && run.updatedAt >= since,
      )
      .map((run) => ({
        task: structuredClone(run.task),
        updatedAt: run.updatedAt,
      }));
  }

  async transactRequest(input: {
    taskId: TaskId;
    requestId: string;
    requestSource: RequestSource;
    requestBinding?: RequestBinding;
    readProviderRouting?: boolean;
    readGithubProjection?: boolean;
    sourceRevision?: WorkRevision;
    decide(state: RequestTransactionState): Decision | Refusal;
  }): Promise<Decision | Refusal> {
    // Do not await while this snapshot and its accepted write are in flight:
    // the in-memory implementation is our reference transaction, so two
    // overlapping callers cannot both observe an absent request id and mint
    // separate runs.
    const key = taskKey(input.taskId);
    const task = structuredClone(this.#tasks.get(key));
    const activeRunId = task?.task.activeRunId;
    const activeRun =
      activeRunId === undefined
        ? undefined
        : structuredClone(this.#runs.get(activeRunId));
    const binding =
      input.requestBinding === undefined
        ? undefined
        : this.#requestBindings.get(
            this.#bindingKey(input.taskId, input.requestBinding.bindingKey),
          );
    const { requestId, nextBinding } = this.#resolveRequestBinding({
      requestId: input.requestId,
      binding: input.requestBinding,
      current: binding,
    });
    const previousRunId = this.#requestRuns.get(
      this.#requestKey(input.taskId, input.requestSource, requestId),
    );
    const previousRun =
      previousRunId === undefined
        ? undefined
        : structuredClone(this.#runs.get(previousRunId));
    const claimedCandidates =
      input.readProviderRouting && task !== undefined
        ? [...this.#runs.values()].filter(
            (run) =>
              taskKey(run.task) === key && run.queue?.state === 'claimed',
          )
        : undefined;
    const revisionKey =
      input.sourceRevision === undefined
        ? undefined
        : `${key}:${input.sourceRevision.key}`;
    const previousSourceRevision =
      revisionKey === undefined
        ? undefined
        : structuredClone(this.#sourceRevisions.get(revisionKey));
    const outcome = input.decide({
      ...(input.readGithubProjection
        ? {
            githubProjection: structuredClone(
              this.#githubAnchorProjections.get(key)?.projection,
            ),
          }
        : {}),
      previousSourceRevision,
      task,
      activeRun,
      requestId,
      previousRun,
      ...(input.readProviderRouting && task !== undefined
        ? {
            latestRun:
              task === undefined
                ? undefined
                : structuredClone(
                    this.#runs.get(`${key}/r${task.task.runCount}`),
                  ),
            retainedClaims: structuredClone(
              (claimedCandidates ?? []).filter((run) =>
                retainsPhysicalClaim(run),
              ),
            ),
          }
        : {}),
    });
    if (!isRefusal(outcome) && outcome.run?.operatorReviewRequest) {
      const { head, deliveryId } = outcome.run.operatorReviewRequest;
      const claim = key + '/' + head;
      const delivery = claim + '/' + deliveryId;
      if (
        this.#refusedApprovalLabels.has(delivery) ||
        this.#pausedApprovals.get(claim) === null
      ) {
        this.#refusedApprovalLabels.add(delivery);
        return { refused: true, reason: 'task-busy' };
      }
    }
    if (nextBinding !== undefined && input.requestBinding !== undefined) {
      this.#requestBindings.set(
        this.#bindingKey(input.taskId, input.requestBinding.bindingKey),
        nextBinding,
      );
    }
    if (isRefusal(outcome)) return outcome;
    this.#apply({ decision: outcome, expectedRevision: task?.revision });
    if (
      revisionKey !== undefined &&
      input.sourceRevision !== undefined &&
      previousSourceRevision === undefined &&
      outcome.task.desiredRevision?.key === input.sourceRevision.key
    ) {
      this.#sourceRevisions.set(
        revisionKey,
        structuredClone(input.sourceRevision),
      );
    }
    return outcome;
  }

  async transactRun(input: {
    runId: string;
    queueEligibilityPipelines?: readonly string[];
    shouldReadQueueEligibility?: (
      state: Pick<RunTransactionState, 'task' | 'run'>,
    ) => boolean;
    decide(state: RunTransactionState): Decision | Refusal;
  }): Promise<Decision | Refusal> {
    // Keep the snapshot and write synchronous, matching `transactRequest`'s
    // reference transaction semantics.
    const run = structuredClone(this.#runs.get(input.runId));
    const task =
      run === undefined
        ? undefined
        : structuredClone(this.#tasks.get(taskKey(run.task)));
    const outcome = input.decide({
      task,
      run,
      ...(input.queueEligibilityPipelines === undefined ||
      input.shouldReadQueueEligibility?.({ task, run }) === false
        ? {}
        : {
            queueEligibility: {
              cooldowns: Object.fromEntries(
                input.queueEligibilityPipelines.map((pipeline) => [
                  pipeline,
                  structuredClone(this.#providerCooldowns.get(pipeline)),
                ]),
              ),
              credentialWindows: Object.fromEntries(
                input.queueEligibilityPipelines.map((pipeline) => [
                  pipeline,
                  structuredClone(this.#credentialWindows.get(pipeline)),
                ]),
              ),
              liveRuns: structuredClone(
                [...this.#runs.values()].filter((candidate) =>
                  input.queueEligibilityPipelines?.some((pipeline) =>
                    claimPeers(pipeline).includes(candidate.pipeline),
                  ),
                ),
              ),
            },
          }),
    });
    if (isRefusal(outcome)) return outcome;
    this.#apply({ decision: outcome, expectedRevision: task?.revision });
    return outcome;
  }

  async apply(input: {
    decision: Decision;
    expectedRevision: number | undefined;
  }): Promise<void> {
    this.#apply(input);
  }

  #apply(input: {
    decision: Decision;
    expectedRevision: number | undefined;
  }): void {
    const { decision, expectedRevision } = input;
    const key = taskKey(decision.task.task);
    const current = this.#tasks.get(key);
    if (current?.revision !== expectedRevision) {
      throw new StoreConflict(decision.task.task);
    }
    const taskRuns = () =>
      [...this.#runs.values()].filter((run) => taskKey(run.task) === key);
    const previousRuns = taskRuns();
    const snapshot = decision.newIssueSnapshot;
    if (
      snapshot !== undefined &&
      !this.#issueSnapshots.has(snapshot.reference.id)
    ) {
      this.#issueSnapshots.set(
        snapshot.reference.id,
        structuredClone(snapshot.issue),
      );
    }
    if (decision.run !== undefined) {
      this.#runs.set(decision.run.runId, structuredClone(decision.run));
      this.#requestRuns.set(
        this.#requestKey(
          decision.run.task,
          decision.run.requestSource,
          decision.run.requestId,
        ),
        decision.run.runId,
      );
    }
    for (const run of decision.additionalRuns ?? []) {
      this.#runs.set(run.runId, structuredClone(run));
      this.#requestRuns.set(
        this.#requestKey(run.task, run.requestSource, run.requestId),
        run.runId,
      );
    }
    // After the runs, so the stored item state reflects them (#3566).
    const revision = (expectedRevision ?? 0) + 1;
    const nextRuns = taskRuns();
    this.#tasks.set(key, {
      task: structuredClone(decision.task),
      revision,
      derived: taskDerivedFrom(decision.task, nextRuns),
    });
    for (const run of [decision.run, ...(decision.additionalRuns ?? [])]) {
      if (run === undefined) continue;
      const ended = endCapacityStreak(
        this.#providerCooldowns.get(run.pipeline),
        run,
      );
      if (ended !== undefined) {
        if (ended.next === undefined)
          this.#providerCooldowns.delete(run.pipeline);
        else this.#providerCooldowns.set(run.pipeline, ended.next);
        continue;
      }
      const cooldown = providerCooldownForRun(run);
      if (cooldown === undefined) continue;
      const merged = mergeProviderCooldown(
        this.#providerCooldowns.get(cooldown.pipeline),
        cooldown,
      );
      if (merged !== undefined)
        this.#providerCooldowns.set(cooldown.pipeline, merged);
    }
    for (const entry of [
      ...decision.outbox,
      ...itemStateEventOutbox({
        previous: { task: current?.task, runs: previousRuns },
        next: { task: decision.task, runs: nextRuns },
        revision,
      }),
    ]) {
      this.#outbox.set(entry.entryId, structuredClone(entry));
    }
  }

  #requestKey(id: TaskId, source: RequestSource, requestId: string): string {
    return JSON.stringify([taskKey(id), requestHistoryKey(source, requestId)]);
  }

  #bindingKey(id: TaskId, bindingKey: string): string {
    return JSON.stringify([taskKey(id), bindingKey]);
  }

  #resolveRequestBinding(input: {
    requestId: string;
    binding?: RequestBinding;
    current?: { canonicalRequestId: string; firstSourceRequestId: string };
  }): {
    requestId: string;
    nextBinding?: { canonicalRequestId: string; firstSourceRequestId: string };
  } {
    if (input.binding === undefined) return { requestId: input.requestId };
    const { binding } = input;
    if (input.current === undefined) {
      return {
        requestId: binding.canonicalRequestId,
        nextBinding: {
          canonicalRequestId: binding.canonicalRequestId,
          firstSourceRequestId: input.requestId,
        },
      };
    }
    if (input.current.canonicalRequestId !== binding.canonicalRequestId) {
      throw new Error('request binding canonical identity mismatch');
    }
    return {
      requestId:
        input.current.firstSourceRequestId === input.requestId
          ? binding.canonicalRequestId
          : input.requestId,
    };
  }

  async beginGithubAnchorProjectionRefresh(
    anchor: GithubAnchorProjection['anchor'],
  ): Promise<number> {
    const key = taskKey(anchor);
    const current = this.#githubAnchorProjections.get(key);
    const refreshGeneration = (current?.refreshGeneration ?? 0) + 1;
    this.#githubAnchorProjections.set(key, {
      ...(current?.projection === undefined
        ? {}
        : { projection: structuredClone(current.projection) }),
      refreshGeneration,
    });
    return refreshGeneration;
  }

  async applyGithubAnchorProjectionRefresh(input: {
    anchor: GithubAnchorProjection['anchor'];
    generation: number;
    projection?: GithubAnchorProjection;
  }): Promise<boolean> {
    const key = taskKey(input.anchor);
    const current = this.#githubAnchorProjections.get(key);
    if (current?.refreshGeneration !== input.generation) return false;
    if (input.projection === undefined) {
      this.#githubAnchorProjections.set(key, {
        refreshGeneration: input.generation,
      });
      return true;
    }
    if (taskKey(input.projection.anchor) !== key) {
      throw new Error(
        'GitHub anchor refresh projection does not match its fence',
      );
    }
    this.#githubAnchorProjections.set(key, {
      projection: structuredClone(
        githubAnchorProjectionSchema.parse(input.projection),
      ),
      refreshGeneration: input.generation,
    });
    return true;
  }

  async readGithubAnchorProjection(
    anchor: GithubAnchorProjection['anchor'],
  ): Promise<GithubAnchorProjection | undefined> {
    const projection = this.#githubAnchorProjections.get(
      taskKey(anchor),
    )?.projection;
    return projection === undefined ? undefined : structuredClone(projection);
  }

  async readGithubAnchorProjections(
    anchors: readonly GithubAnchorProjection['anchor'][],
  ): Promise<(GithubAnchorProjection | undefined)[]> {
    return Promise.all(
      anchors.map((anchor) => this.readGithubAnchorProjection(anchor)),
    );
  }

  async listOpenGithubAnchorProjections(
    limit = 200,
  ): Promise<GithubAnchorProjection[]> {
    return this.#sortedOpenGithubAnchorProjections().slice(0, limit);
  }

  async listOpenGithubAnchorProjectionPage(input: {
    limit: number;
    cursor?: OpenGithubAnchorProjectionCursor;
  }): Promise<OpenGithubAnchorProjectionPage> {
    const all = this.#sortedOpenGithubAnchorProjections();
    const cursor = input.cursor;
    const cursorIndex =
      cursor === undefined
        ? -1
        : all.findIndex(
            (projection) =>
              cursor.sourceUpdatedAt.localeCompare(projection.sourceUpdatedAt) >
                0 ||
              (cursor.sourceUpdatedAt === projection.sourceUpdatedAt &&
                taskKey(cursor.anchor).localeCompare(
                  taskKey(projection.anchor),
                ) > 0),
          );
    // A projection can be refreshed between pages.  Treat the opaque cursor
    // as an ordering boundary rather than requiring its old snapshot to
    // still exist, exactly like Firestore's startAfter values do.
    const start =
      cursor === undefined ? 0 : cursorIndex === -1 ? all.length : cursorIndex;
    const projections = all.slice(start, start + input.limit);
    const last = projections.at(-1);
    return {
      projections,
      ...(last !== undefined && start + input.limit < all.length
        ? {
            nextCursor: {
              sourceUpdatedAt: last.sourceUpdatedAt,
              anchor: structuredClone(last.anchor),
            },
          }
        : {}),
    };
  }

  async listGithubAnchorsMergedSince(
    since: string,
  ): Promise<GithubAnchorProjection['anchor'][]> {
    return structuredClone(
      [...this.#githubAnchorProjections.values()].flatMap(({ projection }) =>
        projection?.mergedAt != null && projection.mergedAt >= since
          ? [projection.anchor]
          : [],
      ),
    );
  }

  async readGithubAnchorMergeEvidence(
    anchors: readonly GithubAnchorProjection['anchor'][],
  ): Promise<(GithubAnchorMergeEvidence | undefined)[]> {
    return (await this.readGithubAnchorProjections(anchors)).map(
      (projection) =>
        projection === undefined
          ? undefined
          : githubAnchorMergeEvidenceSchema.parse(
              Object.fromEntries(
                GITHUB_ANCHOR_MERGE_EVIDENCE_FIELDS.flatMap((field) =>
                  projection[field] === undefined
                    ? []
                    : [[field, projection[field]]],
                ),
              ),
            ),
    );
  }

  #sortedOpenGithubAnchorProjections(): GithubAnchorProjection[] {
    return structuredClone(
      [...this.#githubAnchorProjections.values()]
        .flatMap((entry) =>
          entry.projection === undefined ? [] : [entry.projection],
        )
        .filter((projection) => projection.state === 'open')
        .sort(
          (left, right) =>
            right.sourceUpdatedAt.localeCompare(left.sourceUpdatedAt) ||
            taskKey(right.anchor).localeCompare(taskKey(left.anchor)),
        ),
    );
  }

  async claimPendingOutbox(input: {
    limit: number;
    now: string;
    leaseExpiresAt: string;
    excludeEntryIds?: ReadonlySet<string>;
  }): Promise<LeasedOutboxEntry[]> {
    if (input.limit <= 0) return [];

    const now = Date.parse(input.now);
    const entries = [...this.#outbox.values()];
    const excluded = input.excludeEntryIds;
    const eligible = [
      ...entries.filter(
        (entry) =>
          entry.state === 'leased' && Date.parse(entry.leaseExpiresAt) <= now,
      ),
      // #1548 follow-up: a pending entry still backing off from its last
      // delivery failure (`nextAttemptAt` in the future) is skipped here,
      // the same as an explicitly excluded one -- see
      // `OrchestratorStore.claimPendingOutbox`'s doc comment. Sorted by
      // `byOutboxClaimFairness` (starvation fix) so a never-attempted
      // entry is never stuck behind an arbitrarily larger due-again,
      // already-failing set -- see that function's doc comment.
      ...entries
        .filter(
          (entry) =>
            entry.state === 'pending' &&
            !(excluded?.has(entry.entryId) ?? false) &&
            (entry.nextAttemptAt === undefined ||
              Date.parse(entry.nextAttemptAt) <= now),
        )
        .sort(byOutboxClaimFairness),
    ].slice(0, input.limit);

    const claimed = eligible.map((entry): LeasedOutboxEntry => {
      const { state: _state, ...rest } = entry;
      const next: LeasedOutboxEntry = {
        ...rest,
        state: 'leased',
        claimId: crypto.randomUUID(),
        leaseExpiresAt: input.leaseExpiresAt,
        attempts: entry.attempts + 1,
        updatedAt: input.now,
      };
      this.#outbox.set(entry.entryId, next);
      return next;
    });
    return structuredClone(claimed);
  }

  async settleOutbox(input: OutboxSettlement): Promise<boolean> {
    const settled = settleOutboxEntry(this.#outbox.get(input.entryId), input);
    if (settled === undefined) return false;
    this.#outbox.set(input.entryId, settled);
    return true;
  }

  async wakeOutbox(input: { entryId: string; now: string }): Promise<boolean> {
    const entry = this.#outbox.get(input.entryId);
    const woken = wakeOutboxEntry(entry, input.now);
    if (woken === undefined) return false;
    this.#outbox.set(input.entryId, woken);
    return true;
  }

  async retireOutbox(input: {
    entryId: string;
    now: string;
  }): Promise<boolean> {
    const retired = retireOutboxEntry(
      this.#outbox.get(input.entryId),
      input.now,
    );
    if (retired === undefined) return false;
    this.#outbox.set(input.entryId, retired);
    return true;
  }

  async readWaitingDeliveryTasks(binding: {
    repo: string;
    number?: number;
  }): Promise<VersionedTask[]> {
    return [...this.#tasks.values()]
      .filter(
        (entry) =>
          entry.task.delivery?.state === 'waiting' &&
          entry.task.delivery.repo === binding.repo &&
          (binding.number === undefined ||
            entry.task.delivery.number === binding.number),
      )
      .map((entry) => structuredClone(entry));
  }

  async listNativeTasks(
    limit?: number,
    before?: string,
    state?: TaskDerived['state'],
  ): Promise<VersionedTask[]> {
    // Newest first, matching `FirestoreStore`: `workId` is a ULID, so
    // descending lexicographic order on it is descending creation order.
    // `before`, when given, drops everything from `workId === before`
    // onward -- the same "strictly after the cursor, in this same order"
    // cut `FirestoreStore.startAfter` makes.
    const native = [...this.#tasks.values()]
      .map((entry) => {
        const id = entry.task.task;
        return { entry, workId: isWorkAnchor(id) ? id.workId : undefined };
      })
      .filter(
        (item): item is { entry: VersionedTask; workId: string } =>
          item.workId !== undefined &&
          (before === undefined || item.workId < before) &&
          (state === undefined ||
            item.entry.derived === undefined ||
            item.entry.derived.state === state),
      )
      .sort((a, b) => b.workId.localeCompare(a.workId))
      .map(({ entry }) => entry);
    return structuredClone(native.slice(0, limit ?? 200));
  }

  async listTasks(
    limit?: number,
    before?: TaskListCursor,
  ): Promise<VersionedTask[]> {
    const compare = (
      left: { key: string; updatedAt: string },
      right: { key: string; updatedAt: string },
    ) =>
      right.updatedAt.localeCompare(left.updatedAt) ||
      right.key.localeCompare(left.key);
    const cursor =
      before === undefined
        ? undefined
        : { key: before.taskKey, updatedAt: before.updatedAt };

    const tasks = [...this.#tasks.entries()]
      .map(([key, entry]) => ({ key, entry, updatedAt: entry.task.updatedAt }))
      .sort(compare)
      .filter((entry) => cursor === undefined || compare(entry, cursor) > 0)
      .slice(0, limit ?? 200)
      .map(({ entry }) => entry);
    return structuredClone(tasks);
  }

  async listTasksBySortKey(
    key: TaskSortKey,
    limit?: number,
    before?: TaskListCursor,
  ): Promise<VersionedTask[]> {
    const compare = (
      left: { key: string; value: string },
      right: { key: string; value: string },
    ) =>
      right.value.localeCompare(left.value) ||
      right.key.localeCompare(left.key);
    const cursor =
      before === undefined
        ? undefined
        : { key: before.taskKey, value: before.updatedAt };
    const tasks = [...this.#tasks.entries()]
      .flatMap(([taskKey, entry]) => {
        const value = entry.derived?.[key];
        return value === undefined ? [] : [{ key: taskKey, entry, value }];
      })
      .sort(compare)
      .filter((entry) => cursor === undefined || compare(entry, cursor) > 0)
      .slice(0, limit ?? 200)
      .map(({ entry }) => entry);
    return structuredClone(tasks);
  }

  async listExpiredRuns(now: string): Promise<Run[]> {
    const cutoff = Date.parse(now);
    return structuredClone(
      (await this.listLiveRuns()).filter((run) => {
        const deadline = runRecoveryDeadline(run);
        return deadline !== undefined && Date.parse(deadline) <= cutoff;
      }),
    );
  }

  async listLiveRuns(): Promise<Run[]> {
    return structuredClone(
      [...this.#runs.values()].filter((run) => isLive(run.state)),
    );
  }

  async listRecentRuns(
    limit: number,
    before?: RunListCursor,
    since?: string,
  ): Promise<Run[]> {
    const newestFirst = (
      left: Pick<Run, 'updatedAt' | 'runId'>,
      right: Pick<Run, 'updatedAt' | 'runId'>,
    ) =>
      right.updatedAt.localeCompare(left.updatedAt) ||
      right.runId.localeCompare(left.runId);
    const cursor =
      before === undefined
        ? undefined
        : { updatedAt: before.updatedAt, runId: before.runId };
    return structuredClone(
      [...this.#runs.values()]
        .filter((run) => since === undefined || run.updatedAt >= since)
        .filter((run) => cursor === undefined || newestFirst(cursor, run) < 0)
        .sort(newestFirst)
        .slice(0, limit),
    );
  }

  async readQueueAdmissionStatus(input: {
    pipelines: readonly string[];
    now: string;
  }) {
    const runs = [...this.#runs.values()].filter((run) => isLive(run.state));
    return structuredClone(
      projectQueueAdmissionStatus(
        runs,
        this.#providerCooldowns,
        input.pipelines,
        input.now,
        Object.fromEntries(this.#credentialWindows),
      ),
    );
  }

  async enqueueRun(input: { runId: string; now: string }): Promise<void> {
    const run = this.#runs.get(input.runId);
    if (run === undefined || !isLive(run.state) || run.queue !== undefined)
      return;
    this.#runs.set(input.runId, {
      ...run,
      queue: initialQueue(run),
      updatedAt: input.now,
    });
  }

  async listCredentialOperations(input: {
    now: string;
    limit: number;
  }): Promise<Run[]> {
    return structuredClone(
      [...this.#runs.values()]
        .flatMap((run) => {
          const operation = run.credentialOperation;
          return operation !== undefined && operation.recoverAfter <= input.now
            ? [{ run, recoverAfter: operation.recoverAfter }]
            : [];
        })
        .sort(
          (a, b) =>
            a.recoverAfter.localeCompare(b.recoverAfter) ||
            a.run.runId.localeCompare(b.run.runId),
        )
        .slice(0, input.limit)
        .map((candidate) => candidate.run),
    );
  }

  async claimQueuedRun(input: {
    pipelines: readonly string[];
    now: string;
    claimedBy: string;
    claimedBySubject: string;
    tokenHash: string;
    placementAware?: boolean;
    reviewOnly?: boolean;
    skipBackground?: boolean;
    deferScheduledDreams?: boolean;
    excludeReviews?: boolean;
    allowOperatorReviewRequests?: boolean;
    automaticReviewsEnabledSince?: string | null;
  }): Promise<Run | undefined> {
    const runs = [...this.#runs.values()];
    const eligible = input.pipelines.filter(
      (pipeline) =>
        !providerIsCoolingDown(
          this.#providerCooldowns.get(pipeline),
          input.now,
        ),
    );
    const candidate = selectFairQueuedRun(
      runs.filter(
        (run) =>
          reviewRunAllowed(run, input) &&
          !(input.skipBackground && run.priority === 'background'),
      ),
      runs,
      eligible,
      input.now,
      this.#priorityPositions,
      Object.fromEntries(this.#credentialWindows),
      input.reviewOnly,
      input.deferScheduledDreams,
    );
    if (candidate === undefined) return undefined;
    const claimed = claimQueuedRun(candidate, input);
    this.#runs.set(candidate.runId, claimed);
    this.#priorityPositions.set(
      candidate.pipeline,
      queuePriorityTurnAfter(
        this.#priorityPositions.get(candidate.pipeline) ?? 0,
        candidate.priority ?? 'normal',
      ),
    );
    return structuredClone(claimed);
  }

  async releaseQueuedRunClaim(input: {
    runId: string;
    claimedBy: string;
    tokenHash: string;
    now: string;
    deferredUntil?: string;
  }): Promise<boolean> {
    const outcome = await this.transactRun({
      runId: input.runId,
      decide: ({ task, run }) =>
        task === undefined || run === undefined
          ? { refused: true, reason: 'unknown-run' }
          : releaseQueuedClaim({ ...input, task: task.task, run }),
    });
    return !isRefusal(outcome);
  }

  async listQueuedRuns(limit?: number): Promise<Run[]> {
    return structuredClone(
      [...this.#runs.values()]
        .filter((run) => run.queue?.state === 'queued' && isLive(run.state))
        .sort((a, b) => queueOrderAt(a).localeCompare(queueOrderAt(b)))
        .slice(0, limit),
    );
  }
  async readCredentialWindow(
    pipeline: string,
  ): Promise<ProviderCredentialWindow | undefined> {
    return structuredClone(this.#credentialWindows.get(pipeline));
  }

  async recordCredentialWindow(
    window: ProviderCredentialWindow,
  ): Promise<void> {
    const current = this.#credentialWindows.get(window.pipeline);
    if (
      current !== undefined &&
      (current.observedAt >= window.observedAt ||
        current.refreshDueAt === window.refreshDueAt)
    )
      return;
    this.#credentialWindows.set(window.pipeline, structuredClone(window));
  }

  async readProviderCooldowns(
    pipelines: readonly string[],
  ): Promise<Readonly<Record<string, unknown>>> {
    return Object.fromEntries(
      pipelines.map((pipeline) => [
        pipeline,
        structuredClone(this.#providerCooldowns.get(pipeline)),
      ]),
    );
  }

  async clearProviderCooldown(
    pipeline: string,
    observed: Pick<ProviderCooldown, 'runId' | 'observedAt'>,
    now: string,
  ): Promise<boolean> {
    const current = this.#providerCooldowns.get(pipeline);
    if (
      current?.probeQuota !== true ||
      current.runId !== observed.runId ||
      current.observedAt !== observed.observedAt
    )
      return false;
    if (
      current.expiryOnly !== undefined &&
      providerIsCoolingDown(current.expiryOnly, now)
    )
      this.#providerCooldowns.set(pipeline, current.expiryOnly);
    else this.#providerCooldowns.delete(pipeline);
    return true;
  }
}
import {
  type IssueReference,
  issueSourceKey,
  plainRunEvidence,
  type RunEvidence,
  runEvidenceSchema,
  type TrackerIssue,
  type TrackerIssueProjection,
  trackerIssueProjectionSchema,
} from '@agent-lcars/dispatch-contracts';
