import 'server-only';

import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { isLive, readFullRunMessage } from '@agent-lcars/orchestrator';
import {
  slotItemId,
  storedWorkPayloadSchema,
  type WorkInternalKind,
  type WorkSpec,
} from '@agent-lcars/work';

import {
  type Delivery,
  diagnosis,
  evidence,
  type FailureGroup,
  type Outcome,
  overlay,
  recoveryDecision,
} from './factory';
import { reviewSnapshot } from './factory-github';
import { day, processDue, reserve } from './factory-store';
import {
  correctionSpec,
  investigationSpec,
  verificationSpec,
} from './factory-work';
import { verifiesMergeAt } from './merge-verification';
import type { OrchestratorRouteDeps } from './orchestrator-routes';
import { regressionSpec } from './regression';
import { jobDigest } from './repository-job-definition';
import { RecoveryIneligible } from './repository-jobs';
import {
  jobAutomationPrincipal,
  repositoryJobs,
} from './repository-jobs-runtime';
import { grantForPrincipal, type WorkGrant } from './work-grants';
import { mintItem, sameSpec } from './work-mint';

function wait(item: Outcome, state: string, minutes = 5) {
  item.state = state;
  item.due = Date.now() + minutes * 60000;
}

class Factory {
  constructor(
    readonly runtime: OrchestratorRouteDeps,
    readonly grant: WorkGrant,
    readonly deadline: number,
  ) {}

  /** Admit one of the factory's own follow-ups, recording which kind of
   *  internal work it is. */
  async start(
    item: Outcome,
    kind: WorkInternalKind,
    key: string,
    requested: WorkSpec,
    previous?: WorkSpec,
  ) {
    const id = await slotItemId(key, new Date(item.at));
    const { principal } = this.grant;
    const existing = await this.runtime.store.readTask({ workId: id });
    // A verification may already be running across a rollout, even before
    // its id is saved on the receipt. Match only the exact prior request.
    const spec =
      existing &&
      previous &&
      sameSpec(storedWorkPayloadSchema.parse(existing.task.work).spec, previous)
        ? previous
        : requested;
    if (!existing && Date.now() - Date.parse(item.at) > day) {
      item.state = 'expired';
      return;
    }
    // An unreadable setting throws, which defers this receipt.
    if (
      !existing &&
      kind === 'verification' &&
      item.kind === 'delivery' &&
      !(await verifiesMergeAt(item.at))
    ) {
      item.skipped = true;
      return;
    }
    if (Date.now() + 3000 >= this.deadline) return wait(item, 'queued', 1);
    if (!existing && !(await reserve(id, Date.now()))) {
      wait(item, 'daily limit', 60);
      return;
    }
    const outcome = await mintItem(
      { runtime: this.runtime },
      {
        id,
        spec,
        grantsPrincipal: this.grant,
        origin: { principal, channel: 'cron', internal: kind },
      },
    );
    if (outcome.kind === 'conflict' || outcome.kind === 'forbidden') {
      item.state = 'withheld';
      return;
    }
    const payload = storedWorkPayloadSchema.parse(outcome.task.work);
    if (
      spec.deliverable === 'report' &&
      (payload.origin.principal !== principal ||
        payload.origin.channel !== 'cron' ||
        !sameSpec(payload.spec, spec))
    ) {
      item.state = 'identity mismatch';
      return;
    }
    return id;
  }

  async readReport(id: string) {
    const task = await this.runtime.store.readTask({ workId: id });
    if (!task || task.task.closedAt) return null;
    const runs = await this.runtime.store.listRuns({ workId: id });
    if (!runs.length || runs.some((r) => isLive(r.state))) return;
    const last = runs.sort(
      (a, b) =>
        (parseRunGeneration(b.runId) ?? 0) - (parseRunGeneration(a.runId) ?? 0),
    )[0];
    if (
      !last ||
      last.state !== 'finished' ||
      !last.result?.ok ||
      last.result.summary !== 'report' ||
      last.result.recoveredAfterProviderExit
    )
      return null;
    return (await readFullRunMessage(this.runtime.store, last)) ?? null;
  }

  async delivery(d: Delivery) {
    const { repo, number, head } = d;
    const data = await reviewSnapshot(repo, number, this.deadline);
    const current = data.history[0];
    if (
      !current ||
      current.stale ||
      !current.rows.length ||
      !data.approved ||
      !data.pr.merged ||
      data.head !== head ||
      data.pr.head.repo?.full_name !== repo ||
      data.pr.head.ref.startsWith('factory/') ||
      !data.pr.merged_at ||
      new Date(data.pr.merged_at).toISOString() !== d.at ||
      (d.fingerprint && d.fingerprint !== data.fingerprint)
    ) {
      d.state = 'no matching approval';
      delete d.total;
      delete d.passed;
      return;
    }
    d.review = current.id;
    d.fingerprint = data.fingerprint;
    d.first = data.first;
    d.interventions = data.interventions;
    d.total = current.rows.length;
    d.passed = current.rows.filter((r) => r.status === 'passed').length;
    const source = repo + '#' + number + '@' + head;
    if (data.corrected && !d.regression) {
      const id = await this.start(
        d,
        'regression',
        'regression:' + source,
        regressionSpec(repo, number, head),
      );
      if (!id) return;
      d.regression = id;
    }
    if (d.passed === d.total) {
      d.state = 'verified';
      return;
    }
    if (
      !d.tests &&
      !d.skipped &&
      current.rows.some((row) => row.status === 'unknown' && !row.check)
    ) {
      const id = await this.start(
        d,
        'verification',
        'verification:' + source,
        verificationSpec(d),
        verificationSpec(d, 'original'),
      );
      if (id) {
        d.verification = id;
        const message = await this.readReport(id);
        if (message === undefined) return wait(d, 'verifying');
        const tests = message && evidence(message, head, current.id, d.total);
        if (!tests) {
          d.state = 'no valid report';
          return;
        }
        d.tests = data.applicable(tests);
      } else if (!d.skipped) return;
    }
    const unproven = d.skipped ? 'verification off' : 'incomplete';
    const rows = overlay(current.rows, data.applicable(d.tests ?? []));
    d.passed = rows.filter((r) => r.status === 'passed').length;
    if (
      rows.some(
        (r) => r.observed?.source === 'isolated' && r.status === 'failed',
      )
    ) {
      const id = await this.start(
        d,
        'correction',
        'correction:' + source,
        correctionSpec(d),
      );
      if (!id) return;
      d.correction = id;
      d.state = 'correction requested';
    } else if (d.passed === d.total) d.state = 'verified';
    else if (rows.some((r) => r.check && r.status === 'unknown')) {
      if (Date.now() - Date.parse(d.at) < day) wait(d, 'awaiting checks', 30);
      else d.state = unproven;
    } else d.state = unproven;
  }

  async group(g: FailureGroup) {
    const jobs = repositoryJobs(this.runtime);
    const { store } = jobs.deps;
    const first = g.members[0];
    const representative = first && (await store.readOccurrence(first));
    if (
      !representative ||
      representative.successful !== false ||
      representative.trigger !== 'schedule'
    ) {
      g.state = 'ineligible';
      return;
    }
    if (!g.diagnosis) {
      const id = await this.start(
        g,
        'investigation',
        'investigate:' + g.signature,
        investigationSpec(representative, g.summary),
      );
      if (!id) return;
      g.investigation = id;
      const message = await this.readReport(id);
      if (message === undefined) return wait(g, 'investigating');
      try {
        g.diagnosis = diagnosis.parse(JSON.parse(message ?? 'null'));
      } catch {
        g.state = 'no valid diagnosis';
        return;
      }
    }
    if (!g.diagnosis.transient || g.family !== 'skill-evals') {
      g.state = 'advice only';
      return;
    }
    // All earlier retries have already settled. Only the final one may be live.
    const states: boolean[] = Array.from({ length: g.succeeded }, () => true);
    const last = g.retries.at(-1);
    if (last && g.retries.length > g.succeeded) {
      const saved = await store.readOccurrence(last.id);
      if (
        !saved ||
        saved.workId !== last.workId ||
        saved.trigger !== 'manual' ||
        saved.id !==
          jobDigest([
            saved.jobId,
            this.grant.principal,
            'manual',
            'recover:' + g.members[g.succeeded],
          ])
      ) {
        g.state = 'unbound retry';
        return;
      }
      if (!saved.reconciledAt) return wait(g, 'waiting for retry');
      states.push(
        saved.successful === true && saved.artifact?.successful === true,
      );
      if (states.at(-1)) g.succeeded++;
    }
    const action = recoveryDecision(
      g.summary,
      g.diagnosis.cause,
      states,
      g.members.length,
    );
    if (action !== 'retry') {
      g.state = action;
      return;
    }
    const next = g.members[g.succeeded];
    const member = next && (await store.readOccurrence(next));
    if (
      !member ||
      !member.reconciledAt ||
      member.successful !== false ||
      member.profile.fallbackProfile ||
      jobDigest(member.profile) !== jobDigest(representative.profile) ||
      member.definition.name !== 'skill-evals'
    ) {
      g.state = 'ineligible';
      return;
    }
    if (Date.now() - Date.parse(member.reconciledAt) < 15 * 60000)
      return wait(g, 'cooldown');
    if (Date.now() + 3000 >= this.deadline) return wait(g, 'queued', 1);
    const key = 'recover:' + member.id;
    const saved = await store.readOccurrence(
      jobDigest([member.jobId, this.grant.principal, 'manual', key]),
    );
    if (!saved && Date.now() - Date.parse(g.at) > day) {
      g.state = 'expired';
      return;
    }
    if (!saved && !(await reserve(key, Date.now())))
      return wait(g, 'daily limit', 60);
    try {
      const retry = await jobs.admit(
        member.jobId,
        key,
        this.grant.principal,
        'manual',
        member.definition.digest,
        {},
        true,
        member.profile.name,
        member,
      );
      g.retries.push({ id: retry.id, workId: retry.workId });
      wait(g, g.succeeded ? 'retrying' : 'canary');
    } catch (error) {
      if (!(error instanceof RecoveryIneligible)) throw error;
      g.state = 'ineligible';
    }
  }
}

export async function maintainFactory(
  runtime: OrchestratorRouteDeps,
  deadline: number,
) {
  const principal = jobAutomationPrincipal();
  const grant = principal && grantForPrincipal(principal);
  if (!grant || !grant.pipelines.includes('codex') || Date.now() >= deadline)
    return;
  const factory = new Factory(runtime, grant, deadline);
  await processDue(
    deadline,
    async (row) => {
      if (row.kind === 'group') await factory.group(row);
      else await factory.delivery(row);
    },
    (id, error) =>
      logger.warn(
        'Factory receipt %s deferred: %s',
        id,
        error instanceof Error ? error.name : 'unknown',
      ),
  );
}
