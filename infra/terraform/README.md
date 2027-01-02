# Agent LCARS infrastructure

Terraform owns, by file:

- `main.tf`: project services, the default and `dispatch_controller` Firestore
  databases with their indexes and the `runner-status` TTL field, the
  transcript, `session-archive`, `quick-task-evidence` and `codex-auth` buckets and their custom roles, the
  `dispatch-webhooks` Cloud Tasks queue, runtime secret containers, service
  accounts, GitHub Workload Identity Federation, and the $5/month billing
  budget.
- `job_secrets.tf`: the separate `agent-lcars-job-secrets` project (its own
  billing link, Data Access audit config and `prevent_destroy`), job secret
  containers, `job-secret-writer` and `job-secret-operator`
  ([`docs/job-secrets.md`](../../docs/job-secrets.md)).
- `agent_events.tf`: the agent-events Pub/Sub topic plus per-host
  subscriptions, service accounts and `session-archive` upload folders
  (`homelab`, `laforge`, `laptop`, `pike`, `worf`).
- `github_actions_events.tf`: the GitHub Actions events topic, subscription
  and exporter service account.
- `transcript_search.tf`: the archive's file announcements, the push
  subscription that delivers them to the Console, and the `transcripts` BigQuery
  dataset ([`docs/transcript-search.md`](../../docs/transcript-search.md)).
- `hook_events.tf` and `outline_events.tf`: TTL fields that expire hook
  delivery records and Outline notices and receipts.
- `monitoring.tf`: alert policies and the notification channel.

Secret _values_ are never stored in Terraform state. Branch protection is
not here; see the GitHub ruleset section below.

State lives in the GCS backend declared in `versions.tf`
(`gs://agent-lcars-terraform-state`, prefix `terraform/default`). Supply the
billing account as `TF_VAR_billing_account`.

Firebase App Hosting backend creation is a one-time bootstrap action: create
backend id `agent-lcars` in region `us-central1` for project `agent-lcars`.
Console rollouts do not use App Hosting GitHub auto-build triggers; `main`
deploys through [`.github/workflows/deploy-console.yml`](../../.github/workflows/deploy-console.yml)
and [`tools/deploy-console-prebuilt.mjs`](../../tools/deploy-console-prebuilt.mjs) (#2997).

## CI verification

The required `Verify` job aggregates results from several jobs.
`verify-full` initializes this root with `-backend=false`, checks
formatting and configuration validity, and runs its mock-provider tests. That
path reads neither GCS state nor live Google resources and requires
no cloud credentials. Real plans and applies remain operator-only operations
with the normal backend and credentials.

## GitHub ruleset (`Protect main`)

Branch protection for this repo (live ruleset id 19524095) is declared and
applied by Homelab, in its
[`terraform/github_rulesets.tf`](https://github.com/jlapenna/homelab/blob/main/terraform/github_rulesets.tf).
This repository holds no Terraform for it.

The ruleset moved into Homelab's shared `protect-main` module in 2026-08,
to a root in this repository on 2026-09-21, and back to Homelab on
2026-12-07. Every transfer adopted the live ruleset without changing it, so
the GitHub ruleset was never recreated. Never change branch protection through this
retired infrastructure root or by hand through the GitHub UI or API.

## Dispatch webhook queue backlog alert

`monitoring.tf` defines a Cloud Monitoring alert policy, "Dispatch webhook
queue backlog", that pages when the `dispatch-webhooks` Cloud Tasks queue
either grows past 200 tasks or its non-`ok` task attempt rate stays above
~15/5min for 30 minutes -- the two symptoms of the 2026-09-15/16 incident
where one poisoned GitHub anchor's projection refresh 500'd forever and
starved unrelated webhook deliveries for 40+ minutes with no alert
(agent-lcars#1985, #1988). It notifies a single email channel backed by
`var.alert_email`, which has no default and is supplied at apply time only
(`-var alert_email=<address>` or `TF_VAR_alert_email`) -- the value is never
committed. See the alert policy's own `documentation` block for first
checks, and the homelab oncall runbook
(`jlapenna/homelab` `docs/incidents.md` and `.agents/skills/oncall/SKILL.md`
§1) for the full incident writeup.

## Agent event enqueue failures

The `LCARS agent event enqueue failed` log-based policy catches the bounded
`lcars-agent-events` enqueue failure outcome before a delivery enters Cloud
Tasks. It uses the existing maintainer channel, limits notifications to one
per fifteen minutes, and closes after thirty quiet minutes. The queue backlog
policy cannot see these lost enqueues. Verify the loaded filter against the
Console's natural structured outcomes; do not generate failures to page it.

## Hook event sources

`hook_events.tf` declares the TTL for accepted hook event ids and the
`LCARS hook event intake failed` log-based policy. The registry secret
`AGENT_LCARS_HOOK_SOURCES` is one of the runtime containers in `main.tf`; the
Console reads its latest version at run time, so `apphosting.yaml` does not
bind it. Its value is added by an operator as
[OPERATIONS.md](../../OPERATIONS.md#hook-event-sources) describes.

## Custom domain DNS handoff

Terraform owns the App Hosting association for `lcars.jlapenna.net`; the public
`jlapenna.net` zone is owned separately by the `jlapenna/homelab` Terraform
configuration. Firebase generates the exact DNS records for each domain after
the App Hosting resource exists, so do not guess a CNAME target or point this
name at the homelab Caddy proxy. After an approved apply creates or updates the
domain resource, obtain its current desired records with:

```sh
terraform -chdir=infra/terraform output -json app_hosting_domain_dns_status
```

Apply every requested add or removal verbatim in
`jlapenna/homelab`'s `terraform/cloudflare_dns.tf`, keeping Cloudflare DNS-only
(`proxied = false`). The App Hosting backend will report the domain as connected
only after those records propagate and its certificate becomes active.
