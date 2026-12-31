import 'server-only';

import {
  CLAW_RUNTIME_PIPELINE,
  PIPELINES,
  WORK_CHANNELS,
} from '@agent-lcars/work';
import { z } from 'zod';

const workScopeSchema = z.enum([
  'secrets.admin',
  'costs.reader',
  'review-metrics.reader',
  'work.operator',
  /** Read-only: the GitHub anchor-owner query (`anchorOwner`) and nothing
   *  else. Not `list`/`get` -- item reads are `work.operator`/`work.reaper`
   *  -- and nothing that mutates. The interactive `svc:work-reader` grant
   *  (#2502) also carries work.operator for coding-work and repository-job
   *  operations. */
  'work.reader',
  'work.executor',
  'work.cron',
  /** Internal claw admission (`POST /claw/agents/{owner}/{repo}/{name}/runs`)
   *  on the claw runtimes this same grant lists, and reading and
   *  cancellation of that work. It confers no other Work API read or
   *  mutation. */
  'work.claw.admit',
  /** A host's delivery agent (`svc:agent-events-<host>`): create, list and
   *  remove event subscriptions for sessions on the host its verified
   *  service-account email names (#3538). No Work API read or mutation. */
  'events.deliver',
  'slack.interact',
  /** What an admin sees in the Console: every view, the Inbox, Work items,
   *  issue sources and jobs (docs/console-api.md). Changes also need `work.operator`. */
  'console.admin',
]);

/** A pipeline name checked against the same closed set `workSpecSchema`
 *  requires (`libs/work/src/spec.ts`'s `PIPELINES`) -- so a typo in
 *  `AGENT_LCARS_WORK_GRANTS` is a startup config error, not a silently inert
 *  grant discovered later by a principal who mysteriously has no access. */
const pipelineNameSchema = z.union([
  z.enum([...PIPELINES, 'goose']),
  // Repository-owned claw agents run on executor runtimes named by
  // operator profiles (docs/repository-agents.md); any `claw-*` runtime.
  z.string().regex(CLAW_RUNTIME_PIPELINE),
]);

/** A channel checked against the same closed set `workOriginSchema.channel`
 *  requires (`libs/work/src/spec.ts`'s `WORK_CHANNELS`) -- the same
 *  drift-proofing `pipelineNameSchema` gives pipeline names. Declaring it
 *  here (rather than accepting one from the request body -- see
 *  `itemsContract.create`'s `thread` doc comment) is what keeps the
 *  delivery channel a property of the authenticated identity instead of
 *  something a caller can name for itself. */
const channelSchema = z.enum(WORK_CHANNELS);

const grantSchema = z.strictObject({
  principal: z.string().min(1).max(128),
  subjects: z.array(z.string().min(1).max(256)).min(1),
  pipelines: z.array(pipelineNameSchema).min(1),
  /** Every grant must name the non-empty authority it confers. */
  scopes: z.array(workScopeSchema).min(1),
  /** Absent means "derive it the old way" (`session ? 'console' : 'api'`)
   *  -- see `work-router.ts`'s `create` handler. Declared only for
   *  principals whose outbound delivery target isn't one of those two,
   *  e.g. a Slack-bound service grant. */
  channel: channelSchema.optional(),
});
const grantsSchema = z.array(grantSchema);

export type WorkGrant = z.infer<typeof grantSchema>;

export function parseWorkGrants(raw: string | undefined): WorkGrant[] {
  if (raw === undefined || raw.trim() === '') return [];
  return grantsSchema.parse(JSON.parse(raw));
}

let cached: { raw: string | undefined; grants: WorkGrant[] } | undefined;
export function workGrants(): WorkGrant[] {
  const raw = process.env['AGENT_LCARS_WORK_GRANTS'];
  if (cached === undefined || cached.raw !== raw) {
    cached = { raw, grants: parseWorkGrants(raw) };
  }
  return cached.grants;
}

/** Subjects are compared case-insensitively (emails and GitHub logins are). */
export function resolvePrincipal(
  subject: string,
  grants: WorkGrant[] = workGrants(),
): WorkGrant | undefined {
  const needle = subject.toLowerCase();
  return grants.find((g) => g.subjects.some((s) => s.toLowerCase() === needle));
}

/** Whether a Console login may create native Work. */
export function loginCanCreateWork(login: string | undefined): boolean {
  return (
    login !== undefined &&
    resolvePrincipal(`github:${login}`)?.scopes.includes('work.operator') ===
      true
  );
}

/** Looks up a grant by its canonical LCARS principal (`user:jlapenna`,
 *  `svc:lcars-admin`) rather than by subject -- what a schedule's
 *  `createdBy` field already stores. Used only by the schedule tick, which
 *  must re-check the schedule creator's grant, not the tick caller's
 *  separate `work.cron` authority. */
export function grantForPrincipal(
  principal: string,
  grants: WorkGrant[] = workGrants(),
): WorkGrant | undefined {
  return grants.find((g) => g.principal === principal);
}

/** Automatic repository-job activation and execution are attributed to the
 * unique Work grant holding `work.cron` for the `goose` pipeline (#3217).
 * Zero or multiple matching grants disable automatic job authority. */
export function jobAutomationPrincipalForGrants(
  grants: readonly WorkGrant[] = workGrants(),
): string | undefined {
  const scheduler = grants.filter(
    (grant) =>
      grant.scopes.includes('work.cron') && grant.pipelines.includes('goose'),
  );
  return scheduler.length === 1 ? scheduler[0]!.principal : undefined;
}
