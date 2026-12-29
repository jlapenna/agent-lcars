locals {
  services = toset([
    "firebaseapphosting.googleapis.com", "artifactregistry.googleapis.com",
    "billingbudgets.googleapis.com", "cloudbuild.googleapis.com",
    "cloudbilling.googleapis.com",
    "cloudtasks.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com", "firebase.googleapis.com",
    "firestore.googleapis.com", "iam.googleapis.com",
    "iamcredentials.googleapis.com", "monitoring.googleapis.com",
    "pubsub.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com", "serviceusage.googleapis.com",
    "storage.googleapis.com", "sts.googleapis.com",
  ])
  github_repositories = concat([
    "${var.github_owner}/${var.github_repository}",
    var.sprinkles_repository,
    var.homelab_repository,
  ], var.additional_fleet_repositories)
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_project_service" "services" {
  for_each           = local.services
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_firebase_project" "this" {
  provider   = google-beta
  project    = var.project_id
  depends_on = [google_project_service.services]
}

resource "google_firebase_app_hosting_domain" "production" {
  provider        = google-beta
  project         = var.project_id
  location        = var.region
  backend         = "agent-lcars"
  domain_id       = "lcars.jlapenna.net"
  deletion_policy = "ABANDON"
  depends_on      = [google_firebase_project.this]
}

resource "google_firestore_database" "default" {
  provider                = google-beta
  project                 = var.project_id
  name                    = "(default)"
  location_id             = "nam5"
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"
  deletion_policy         = "ABANDON"
  depends_on              = [google_firebase_project.this]
}

# The issue-owner query (#2502, apps/console/src/lib/cli-sessions.ts with
# `exhaustive`) lists `sessions` with `source == "cli"` and a
# `lastActivityAt >=` cutoff -- an equality+range compound query Firestore
# refuses without this composite index (libs/telemetry/src/server/store.ts's
# ListSessionDocsOptions.source). Without it every owner answer degrades to
# "CLI sessions unavailable".
resource "google_firestore_index" "sessions_source_last_activity" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "sessions"
  query_scope = "COLLECTION"

  fields {
    field_path = "source"
    order      = "ASCENDING"
  }
  fields {
    field_path = "lastActivityAt"
    order      = "ASCENDING"
  }
}

# The issue-owner query (#2502) reads only the anchor repository's CLI
# sessions: `source == "cli"`, `repo.owner ==`, `repo.name ==` and a
# `lastActivityAt >=` cutoff (libs/telemetry/src/server/store.ts's
# ListSessionDocsOptions.repo). Filtering by repository in Firestore keeps the
# page from filling with other repositories' and host-scoped sessions, which
# made every owner answer incomplete.
resource "google_firestore_index" "sessions_source_repo_last_activity" {
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "sessions"
  query_scope = "COLLECTION"

  fields {
    field_path = "source"
    order      = "ASCENDING"
  }
  fields {
    field_path = "repo.owner"
    order      = "ASCENDING"
  }
  fields {
    field_path = "repo.name"
    order      = "ASCENDING"
  }
  fields {
    field_path = "lastActivityAt"
    order      = "ASCENDING"
  }
}

# A range on lastActivityAt with a sum on a materialized spend field
# requires a composite index. Keep both in the sessions writers' database.
resource "google_firestore_index" "sessions_spend" {
  for_each    = toset(["spend.tokens", "spend.costUsd"])
  project     = var.project_id
  database    = google_firestore_database.default.name
  collection  = "sessions"
  query_scope = "COLLECTION"

  fields {
    field_path = "lastActivityAt"
    order      = "ASCENDING"
  }
  fields {
    field_path = each.value
    order      = "ASCENDING"
  }
}

# The runner autoscaler stamps `expireAt` on its `runner-status` snapshots and
# readers assume Firestore deletes them after it: every Bridge, Agents and
# Shuttlebay render reads the collection. `index_config` is omitted so the
# field keeps its automatic single-field indexes. `sessions` has no TTL policy
# on purpose: session entries are permanent, whatever `expireAt` they carry.
resource "google_firestore_field" "runner_status_expire_at_ttl" {
  project    = var.project_id
  database   = google_firestore_database.default.name
  collection = "runner-status"
  field      = "expireAt"
  ttl_config {}
}

# Controller state is isolated from worker telemetry at the Firestore database
# boundary. IAM Conditions below grant every runtime identity access to exactly
# one database; a worker-held telemetry credential can therefore never mutate
# the orchestrator's `orchestrator-*` collections (tasks, runs, outbox,
# GitHub anchors).
resource "google_firestore_database" "dispatch_controller" {
  provider                = google-beta
  project                 = var.project_id
  name                    = "dispatch-controller"
  location_id             = "nam5"
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"
  deletion_policy         = "ABANDON"
  depends_on              = [google_firebase_project.this]
}

# The Work list filters the backfilled projection while keeping its work-ID
# cursor and excluding GitHub anchors (which have no task.task.workId).
resource "google_firestore_index" "native_tasks_state_work_id" {
  project     = var.project_id
  database    = google_firestore_database.dispatch_controller.name
  collection  = "orchestrator-tasks"
  query_scope = "COLLECTION"

  fields {
    field_path = "derived.state"
    order      = "ASCENDING"
  }
  fields {
    field_path = "task.task.workId"
    order      = "DESCENDING"
  }
}

# The Inbox reads only the runs that reported a result inside its window
# (listRunRefsWithSummary), not every such run ever recorded.
resource "google_firestore_index" "runs_result_summary_updated_at" {
  project     = var.project_id
  database    = google_firestore_database.dispatch_controller.name
  collection  = "orchestrator-runs"
  query_scope = "COLLECTION"

  fields {
    field_path = "result.summary"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "ASCENDING"
  }
}

# Zero-content artifact pointer queries (docs/artifacts.md): session, native
# Work, and repository job occurrence lists ordered newest-first.
resource "google_firestore_index" "artifacts_owner_session_updated_at" {
  project     = var.project_id
  database    = google_firestore_database.dispatch_controller.name
  collection  = "artifacts"
  query_scope = "COLLECTION"

  fields {
    field_path = "owner.kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "owner.host"
    order      = "ASCENDING"
  }
  fields {
    field_path = "owner.sessionId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "artifacts_owner_work_updated_at" {
  project     = var.project_id
  database    = google_firestore_database.dispatch_controller.name
  collection  = "artifacts"
  query_scope = "COLLECTION"

  fields {
    field_path = "owner.kind"
    order      = "ASCENDING"
  }
  fields {
    field_path = "owner.workId"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "DESCENDING"
  }
}

resource "google_firestore_index" "artifacts_job_occurrence_updated_at" {
  project     = var.project_id
  database    = google_firestore_database.dispatch_controller.name
  collection  = "artifacts"
  query_scope = "COLLECTION"

  fields {
    field_path = "jobOccurrence"
    order      = "ASCENDING"
  }
  fields {
    field_path = "updatedAt"
    order      = "DESCENDING"
  }
}

resource "google_storage_bucket" "transcripts" {
  name                        = "${var.project_id}-session-transcripts"
  location                    = "US"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning { enabled = true }
  # Explicitly consented CLI snapshots have bounded retention independent
  # of the historical runner archives in this same bucket.
  lifecycle_rule {
    condition {
      age            = 7
      matches_prefix = ["cli-consented-v1/"]
      with_state     = "ANY"
    }
    action { type = "Delete" }
  }
  lifecycle_rule {
    condition {
      age        = 90
      with_state = "ARCHIVED"
    }
    action { type = "Delete" }
  }
  depends_on = [google_project_service.services]
}

# Transcripts of every archived session, host and runner. The writer stamps
# each object's custom time with the session's last activity, and the object is
# deleted 90 days after it. The age rule catches an object without the stamp.
# Nothing here is recoverable once deleted, so versioning and soft delete are
# off.
resource "google_storage_bucket" "session_archive" {
  name                        = "${var.project_id}-session-archive"
  location                    = "US"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning { enabled = false }
  soft_delete_policy { retention_duration_seconds = 0 }
  lifecycle_rule {
    condition { days_since_custom_time = 90 }
    action { type = "Delete" }
  }
  lifecycle_rule {
    condition { age = 120 }
    action { type = "Delete" }
  }
  depends_on = [google_project_service.services]
}

resource "google_storage_bucket" "quick_task_evidence" {
  name                        = "${var.project_id}-quick-task-evidence"
  location                    = "US"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning { enabled = false }
  soft_delete_policy { retention_duration_seconds = 0 }
  depends_on = [google_project_service.services]
}

# Codex refreshes the subscription credential during an agent run.  The
# current Secret Manager lineage remains the rollback path until the fleet
# has been seeded and the lane is cut over, but it cannot safely be the
# durable writer: version adds are not conditional.  This bucket is the
# additive Phase 1 destination.  Each repository receives one object and
# can replace it only through the object's generation precondition.
resource "google_storage_bucket" "codex_auth" {
  name                        = "${var.project_id}-codex-auth"
  location                    = "US"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning { enabled = true }
  soft_delete_policy { retention_duration_seconds = 0 }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 7
      with_state                 = "ARCHIVED"
    }
    action { type = "Delete" }
  }
  depends_on = [google_project_service.services]
}

resource "google_project_iam_custom_role" "codex_auth_runtime" {
  role_id     = "codexAuthRuntime"
  title       = "Codex auth runtime"
  description = "Read and generation-CAS replace the centrally owned Codex auth object."
  permissions = [
    "storage.objects.create",
    "storage.objects.get",
    "storage.objects.delete",
  ]
}

resource "google_project_iam_custom_role" "quick_task_evidence_runtime" {
  role_id     = "quickTaskEvidenceRuntime"
  title       = "Quick Task evidence runtime"
  description = "Create, read, and delete immutable Quick Task evidence objects."
  permissions = [
    "storage.objects.create",
    "storage.objects.get",
    "storage.objects.delete",
  ]
}

# Replacing an object needs delete as well as create. A host never reads back
# what it uploaded, so this role has no get or list.
resource "google_project_iam_custom_role" "session_archive_host_upload" {
  role_id     = "sessionArchiveHostUpload"
  title       = "Session archive host upload"
  description = "Create, replace and delete transcript objects without reading them."
  permissions = [
    "storage.objects.create",
    "storage.objects.delete",
  ]
}

resource "google_project_iam_custom_role" "transcript_object_writer" {
  role_id     = "transcriptObjectWriter"
  title       = "Transcript object writer"
  description = "Create, read and delete transcript objects by name, without listing."
  permissions = [
    "storage.objects.create",
    "storage.objects.get",
    "storage.objects.delete",
  ]
}

resource "google_project_iam_custom_role" "transcript_bucket_settings" {
  role_id     = "transcriptBucketSettings"
  title       = "Transcript bucket settings reader"
  description = "Read a transcript bucket's settings, such as its deletion rules, but none of its objects."
  permissions = ["storage.buckets.get"]
}

resource "google_project_iam_custom_role" "session_archive_console" {
  role_id     = "sessionArchiveConsole"
  title       = "Session archive Console access"
  description = "List, read and delete archived transcripts."
  permissions = [
    "storage.objects.delete",
    "storage.objects.get",
    "storage.objects.list",
  ]
}

# Runners only, once hosts hold host_telemetry's key.
resource "google_service_account" "telemetry_writer" {
  account_id   = "telemetry-writer"
  display_name = "Agent LCARS telemetry writer"
}

resource "google_project_iam_member" "writer_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.telemetry_writer.email}"
  condition {
    title       = "telemetry-default-database"
    description = "Telemetry writers cannot access dispatch-controller."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${google_firestore_database.default.name}\""
  }
}

# The identity of every enrolled host's hooks and transcript sharer: session
# entries, and the seven-day shared copies. It cannot reach runner transcripts
# and has no Work API grant, unlike telemetry_writer.
resource "google_service_account" "host_telemetry" {
  account_id   = "host-telemetry"
  display_name = "Agent LCARS host session telemetry"
}

resource "google_project_iam_member" "host_telemetry_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.host_telemetry.email}"
  condition {
    title       = "host-telemetry-default-database"
    description = "Host telemetry cannot access dispatch-controller."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${google_firestore_database.default.name}\""
  }
}

resource "google_storage_bucket_iam_member" "host_telemetry_shared_copies" {
  bucket = google_storage_bucket.transcripts.name
  role   = google_project_iam_custom_role.transcript_object_writer.name
  member = "serviceAccount:${google_service_account.host_telemetry.email}"
  condition {
    title       = "host-telemetry-shared-copies"
    description = "Confines hosts to the consented seven-day copies."
    expression  = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.transcripts.name}/objects/cli-consented-v1/\")"
  }
}

# The sharer verifies the deployed retention policy before it uploads.
resource "google_storage_bucket_iam_member" "host_telemetry_transcripts_settings" {
  bucket = google_storage_bucket.transcripts.name
  role   = google_project_iam_custom_role.transcript_bucket_settings.name
  member = "serviceAccount:${google_service_account.host_telemetry.email}"
}

resource "google_project_iam_member" "apphosting_firestore" {
  project    = var.project_id
  role       = "roles/datastore.viewer"
  member     = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  depends_on = [google_firebase_project.this]
  condition {
    title       = "console-default-database-reader"
    description = "The console reads telemetry only; controller access is granted separately at hosted cutover."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${google_firestore_database.default.name}\""
  }
}

# The hosted controller is the only writer for dispatch state. Keep the grant
# at the dedicated database boundary; the console remains read-only in
# telemetry's default database above.
resource "google_project_iam_member" "apphosting_dispatch_controller" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  depends_on = [
    google_firebase_project.this,
    google_firestore_database.dispatch_controller,
  ]
  condition {
    title       = "hosted-dispatch-controller-writer"
    description = "Hosted admission writes only the dispatch controller database."
    expression  = "resource.name == \"projects/${var.project_id}/databases/${google_firestore_database.dispatch_controller.name}\""
  }
}

# GitHub's webhook response deadline is shorter than the controller's bounded
# lease wait. Admission therefore acknowledges only after a named Cloud Task
# durably owns the exact signed request; this queue retries broker processing.
resource "google_cloud_tasks_queue" "dispatch_webhooks" {
  project         = var.project_id
  location        = var.region
  name            = "dispatch-webhooks"
  deletion_policy = "ABANDON"

  rate_limits {
    max_concurrent_dispatches = 10
    max_dispatches_per_second = 10
  }

  retry_config {
    max_attempts       = 100
    max_retry_duration = "86400s"
    min_backoff        = "1s"
    max_backoff        = "60s"
    max_doublings      = 5
  }

  stackdriver_logging_config {
    sampling_ratio = 1
  }

  depends_on = [google_project_service.services]
}

resource "google_cloud_tasks_queue_iam_member" "apphosting_dispatch_webhooks_enqueuer" {
  project  = var.project_id
  location = google_cloud_tasks_queue.dispatch_webhooks.location
  name     = google_cloud_tasks_queue.dispatch_webhooks.name
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

# Cloud Tasks signs the deferred Linear processor request as this existing
# runtime identity. The enqueuer may attach only its own service account.
resource "google_service_account_iam_member" "apphosting_webhook_task_identity" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_storage_bucket_iam_member" "apphosting_transcripts" {
  bucket = google_storage_bucket.transcripts.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_storage_bucket_iam_member" "apphosting_session_archive" {
  bucket = google_storage_bucket.session_archive.name
  role   = google_project_iam_custom_role.session_archive_console.name
  member = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_storage_bucket_iam_member" "writer_session_archive" {
  bucket = google_storage_bucket.session_archive.name
  role   = google_project_iam_custom_role.transcript_object_writer.name
  member = "serviceAccount:${google_service_account.telemetry_writer.email}"
  condition {
    title       = "runner-transcripts"
    description = "Confines runners to their own folder of the archive."
    expression  = "resource.name.startsWith(\"projects/_/buckets/${google_storage_bucket.session_archive.name}/objects/runs/\")"
  }
}

resource "google_storage_bucket_iam_member" "apphosting_quick_task_evidence" {
  bucket = google_storage_bucket.quick_task_evidence.name
  role   = google_project_iam_custom_role.quick_task_evidence_runtime.name
  member = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "apphosting_secrets" {
  for_each  = google_secret_manager_secret.runtime
  project   = var.project_id
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_storage_bucket_iam_member" "writer_transcripts" {
  bucket = google_storage_bucket.transcripts.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.telemetry_writer.email}"
}

# The consented CLI writer verifies the deployed retention policy before upload.
resource "google_storage_bucket_iam_member" "writer_transcripts_metadata" {
  bucket = google_storage_bucket.transcripts.name
  role   = "roles/storage.legacyBucketReader"
  member = "serviceAccount:${google_service_account.telemetry_writer.email}"
}

resource "google_service_account" "github_deployer" {
  account_id   = "github-deployer"
  display_name = "Agent LCARS GitHub Actions deployer"
}

# Reads one HMAC secret while configuring the GitHub App hook. It has no
# project-level role and is reachable only from its exact reviewed main
# workflow through the dedicated pool below.
resource "google_service_account" "github_app_webhook_configurator" {
  account_id   = "github-app-webhook-config"
  display_name = "Agent LCARS GitHub App webhook configurator"
}

resource "google_secret_manager_secret_iam_member" "github_app_webhook_configurator" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_WEBHOOK_SECRET"].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.github_app_webhook_configurator.email}"
}

# Reads the reviewer App's private key so the scheduled audit can assert that
# App's registration and installations against tools/iam-contract/model.json
# (#3901). Same shape as the webhook configurator: no project-level role, and
# reachable only from its exact reviewed main workflow through its own pool.
resource "google_service_account" "app_registration_audit" {
  account_id   = "app-registration-audit"
  display_name = "Agent LCARS GitHub App registration audit"
}

resource "google_secret_manager_secret_iam_member" "app_registration_audit" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_author_app_private_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.app_registration_audit.email}"
}

# App Hosting imports the already built image; the normal workflow uploads it
# to this existing Firebase-managed repository without creating a Cloud Build.
resource "google_artifact_registry_repository_iam_member" "console_image_uploader" {
  project    = var.project_id
  location   = var.region
  repository = "firebaseapphosting-images"
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.github_deployer.email}"
}

resource "google_project_iam_member" "deployer_roles" {
  for_each = toset([
    "roles/firebase.admin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser",
    "roles/resourcemanager.projectIamAdmin",
    "roles/serviceusage.serviceUsageConsumer",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.github_deployer.email}"
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  attribute_condition = "assertion.repository in [${join(", ", [for repository in local.github_repositories : "'${repository}'"])}]"
  oidc { issuer_uri = "https://token.actions.githubusercontent.com" }
}

# Privileged identities never trust the repository-wide pool. A separate pool
# is required (not merely another provider in the shared pool), because WIF
# service-account principals are pool-scoped and otherwise indistinguishable
# after token exchange.
resource "google_iam_workload_identity_pool" "github_deployer" {
  workload_identity_pool_id = "github-deployer"
  display_name              = "GitHub console deployer"
}

resource "google_iam_workload_identity_pool_provider" "github_deployer" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github_deployer.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub deploy-console main"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  attribute_condition = "assertion.repository == '${var.github_owner}/${var.github_repository}' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == '${var.github_owner}/${var.github_repository}/.github/workflows/deploy-console.yml@refs/heads/main'"
  oidc { issuer_uri = "https://token.actions.githubusercontent.com" }
}

resource "google_iam_workload_identity_pool" "github_app_webhook_configurator" {
  workload_identity_pool_id = "github-app-webhook-config"
  display_name              = "GitHub App webhook config"
}

resource "google_iam_workload_identity_pool_provider" "github_app_webhook_configurator" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github_app_webhook_configurator.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub App webhook config main"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  attribute_condition = "assertion.repository == '${var.github_owner}/${var.github_repository}' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == '${var.github_owner}/${var.github_repository}/.github/workflows/configure-github-app-webhook.yml@refs/heads/main'"
  oidc { issuer_uri = "https://token.actions.githubusercontent.com" }
}

resource "google_iam_workload_identity_pool" "app_registration_audit" {
  workload_identity_pool_id = "app-registration-audit"
  display_name              = "GitHub App registration audit"
}

resource "google_iam_workload_identity_pool_provider" "app_registration_audit" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.app_registration_audit.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "App registration audit main"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  attribute_condition = "assertion.repository == '${var.github_owner}/${var.github_repository}' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == '${var.github_owner}/${var.github_repository}/.github/workflows/onboarding-audit.yml@refs/heads/main'"
  oidc { issuer_uri = "https://token.actions.githubusercontent.com" }
}

resource "google_service_account_iam_member" "app_registration_audit_impersonation" {
  service_account_id = google_service_account.app_registration_audit.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.app_registration_audit.name}/attribute.repository/${var.github_owner}/${var.github_repository}"
}

resource "google_service_account_iam_member" "github_deployer_impersonation" {
  service_account_id = google_service_account.github_deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github_deployer.name}/attribute.repository/${var.github_owner}/${var.github_repository}"
}

resource "google_service_account_iam_member" "github_app_webhook_configurator_impersonation" {
  service_account_id = google_service_account.github_app_webhook_configurator.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github_app_webhook_configurator.name}/attribute.repository/${var.github_owner}/${var.github_repository}"
}

resource "google_service_account_iam_member" "agent_lcars_writer_impersonation" {
  service_account_id = google_service_account.telemetry_writer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_owner}/${var.github_repository}"
}

resource "google_secret_manager_secret" "runtime" {
  # #1284: AGENT_LCARS_GITHUB_TOKEN's container is retired here (the console
  # runtime no longer references it - see apps/console/apphosting.yaml and
  # apps/console/src/lib/github-{client,app-tokens}.ts, both now on
  # AGENT_LCARS_APP_CLIENT_ID/AGENT_LCARS_APP_PRIVATE_KEY for every request).
  # Removing this container also drops its
  # google_secret_manager_secret_iam_member.apphosting_secrets grant below,
  # since that resource's for_each mirrors this one. This does NOT delete the
  # secret's stored VALUE or revoke the classic PAT it holds - Terraform owns
  # secret containers, never secret values (see AGENTS.md's guardrails), and
  # revocation must happen only after a maintainer verifies the App-token
  # cutover live (reads, a mutation, and home-repo dispatch). That is
  # deliberately left as manual maintainer cleanup, not part of this PR/apply.
  for_each = toset([
    "AUTH_SECRET",
    "AUTH_GITHUB_ID",
    "AUTH_GITHUB_SECRET",
    "AGENT_LCARS_WEBHOOK_SECRET",
    "AGENT_LCARS_HANDOFF_SUMMARY_API_KEY",
    "AGENT_LCARS_PUSH_VAPID",
    "AGENT_LCARS_LINEAR_API_KEY",
    "AGENT_LCARS_LINEAR_WEBHOOK_SECRET",
    "AGENT_LCARS_OUTLINE_WEBHOOK_SECRET",
    # The registry of webhook event sources (#3849). The Console reads its
    # latest version at run time, so apphosting.yaml does not bind it and a
    # new version registers a source without a rollout.
    "AGENT_LCARS_HOOK_SOURCES",
    "AGENT_LCARS_SLACK",
  ])
  secret_id = each.value
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

# Linear credentials are runtime values supplied through Secret Manager, never
# through Terraform. Match App Hosting's existing secret metadata/version grants.
resource "google_secret_manager_secret_iam_member" "linear_viewer" {
  for_each  = toset(["AGENT_LCARS_LINEAR_API_KEY", "AGENT_LCARS_LINEAR_WEBHOOK_SECRET"])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime[each.value].secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "linear_version_manager" {
  for_each  = toset(["AGENT_LCARS_LINEAR_API_KEY", "AGENT_LCARS_LINEAR_WEBHOOK_SECRET"])
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime[each.value].secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}

# App Hosting resolves secret-version metadata during rollout preparation and
# manages versions through its service agent, in addition to runtime access.
resource "google_secret_manager_secret_iam_member" "handoff_summary_viewer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_HANDOFF_SUMMARY_API_KEY"].secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "handoff_summary_version_manager" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_HANDOFF_SUMMARY_API_KEY"].secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "inbox_push_viewer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_PUSH_VAPID"].secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "inbox_push_version_manager" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_PUSH_VAPID"].secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}

# Playwright storage state for the dedicated production verification identity.
# This is a tooling credential, not an App Hosting runtime secret: a maintainer
# mints/rotates its VALUE with `console:mint-session`, while the headless Codex
# identity receives read access to this container only. In particular, it must
# never receive access to AUTH_SECRET, which is what makes minting possible.
resource "google_secret_manager_secret" "admin_storage_state" {
  secret_id = "AGENT_LCARS_ADMIN_STORAGE_STATE"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

resource "google_secret_manager_secret" "telemetry_writer_key" {
  secret_id = "AGENT_TELEMETRY_WRITER_KEY_JSON"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

# Write credential for the self-hosted Nx remote cache on spark. Terraform
# owns the container; the VALUE is minted by hand with `openssl rand -hex 32`
# on the cache host and copied here with `gcloud secrets versions add`.
#
# This is the second of the two sources tools/setup-nx-remote-cache.sh tries,
# and it exists for the case the first cannot serve: a run outside the
# maintainer's home directory, which has workload identity but no age key.
# See docs/nx-remote-cache.md.
#
# The lowercase-hyphen secret_id is deliberate and must match what that script
# and sprinkles' tools/setup-repo.sh look up. It is the same credential and
# the same name in both repos' projects; the cache server holds exactly one
# write token fleet-wide (homelab#500 tracks making that per-consumer).
resource "google_secret_manager_secret" "nx_cache_access_token" {
  secret_id = "nx-cache-access-token"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

# The agent jobs are the only identities that reach this from CI, and both
# already receive the same token through the NX_CACHE_TOKEN Actions secret,
# so granting read here widens no blast radius -- it only lets a job that
# runs the setup script resolve the credential the same way a workstation
# does. Scoped to this one secret rather than a project-level role, for the
# reason spelled out on codex_auth_accessor below.
resource "google_secret_manager_secret_iam_member" "nx_cache_access_token_accessor" {
  for_each = toset([
    google_service_account.codex_agent.email,
  ])
  secret_id = google_secret_manager_secret.nx_cache_access_token.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${each.value}"
}

resource "google_service_account" "codex_agent" {
  account_id   = "codex-agent"
  display_name = "Agent LCARS Codex issue agent"
}

# Deliberately read-only and scoped to the minted browser session alone. The
# agent can reuse the bearer credential for approved production UI checks but
# cannot mint one, rotate it, or read the Auth.js key that signs all sessions.
resource "google_secret_manager_secret_iam_member" "admin_storage_state_accessor" {
  secret_id = google_secret_manager_secret.admin_storage_state.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.codex_agent.email}"
}

# The fleet's ONE Claude subscription token (#1350). Terraform owns the
# container only - the value is minted by the maintainer
# (`claude setup-token`) and published with
# `gcloud secrets versions add CLAUDE_CODE_OAUTH_TOKEN --data-file=-`. It
# never lives in this repo or in a GitHub Actions secret.
#
# Contrast Codex authentication, which uses one LCARS-owned GCS object
# with generation-CAS because it rotates on every run. This
# credential never rotates - `claude setup-token` mints it once and nothing
# writes it back - so a single shared, read-only copy is safe fleet-wide,
# and there is deliberately NO secretVersionAdder grant below. The lane
# reads; only a human writes.
resource "google_secret_manager_secret" "claude_oauth" {
  secret_id = "CLAUDE_CODE_OAUTH_TOKEN"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

# Dedicated Secret Manager accessor identity for CLAUDE_CODE_OAUTH_TOKEN,
# pinned in tools/iam-contract/model.json. It holds accessor on this single
# secret only and carries zero GitHub Actions WIF impersonation bindings now
# that hosted agent lanes are retired (#1599).
resource "google_service_account" "claude_token_reader" {
  account_id   = "claude-token-reader"
  display_name = "QueueExecutor Claude subscription-token reader"
}

resource "google_secret_manager_secret_iam_member" "claude_oauth_accessor" {
  secret_id = google_secret_manager_secret.claude_oauth.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.claude_token_reader.email}"
}

resource "google_service_account_iam_member" "codex_agent_impersonation" {
  service_account_id = google_service_account.codex_agent.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_owner}/${var.github_repository}"
}

# Work API identity for interactive maintainer sessions (#2502).
# The historical work-reader name remains stable. It holds no project role;
# Google ID tokens resolve to the Console's svc:work-reader grant, which
# carries work.reader, costs.reader and work.operator for coding pipelines
# and goose (repository jobs).
# Work authority is declared in apps/console/apphosting.yaml, not by IAM.
resource "google_service_account" "work_reader" {
  account_id   = "work-reader"
  display_name = "Agent LCARS read-only Work API caller"
}

# The maintainer's own Google account (what interactive hosts sign in as) may
# impersonate the reader and nothing else. serviceAccountTokenCreator rather
# than serviceAccountOpenIdTokenCreator: `gcloud auth print-identity-token
# --impersonate-service-account`, which the Work CLI shells out to, first
# refreshes impersonated access-token credentials before asking for the ID
# token. The access token is inert because the account holds no role.
resource "google_service_account_iam_member" "work_reader_token_creator" {
  service_account_id = google_service_account.work_reader.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "user:jlapenna@gmail.com"
}

# Dedicated Work API schedule-ticker and repository-job automation identity
# (#3217). It holds no project role and no resource grant: its only use is
# minting a Google ID token for the autoscaler's schedule/maintenance ticker
# (`LCARS_SCHEDULER_CREDENTIALS`), keeping `work.cron` separate from the
# runner-mounted `telemetry-writer` executor key.
resource "google_service_account" "job_scheduler" {
  account_id   = "job-scheduler"
  display_name = "Agent LCARS schedule ticker and job automation caller"
}

# Homelab-ops claw zone executor (agent-lcars#3349; spec "### `claw`",
# execution zones). It holds no project role and no resource grant: its only
# use is minting a Google ID token for the Work API, where its grant admits
# work.executor for the zone's own claw pipelines only. The key lives in the
# Homelab vault (claw_zone_executor_key_json) and is mounted only into the
# zone executor on the homelab controller, never into claw Job pods, so zone
# Jobs cannot claim work and the shared executor key cannot claim zone work.
resource "google_service_account" "claw_homelab_ops" {
  account_id   = "claw-homelab-ops"
  display_name = "Agent LCARS homelab-ops claw zone executor"
}

# Maintainer-only claw admission (agent-lcars#3349 phase 3a acceptance). It
# holds no project role, no resource grant and no key: its only use is
# minting a Google ID token whose email the Console resolves to the
# `svc:claw-operator` Work grant, which carries work.claw.admit for the claw
# pipelines and nothing else, so the Work CLI can admit and cancel read-only
# claw investigations without a browser session. As with work_reader, only
# the maintainer's own Google account may impersonate it.
resource "google_service_account" "claw_operator" {
  account_id   = "claw-operator"
  display_name = "Agent LCARS maintainer claw admission"
}

resource "google_service_account_iam_member" "claw_operator_token_creator" {
  service_account_id = google_service_account.claw_operator.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "user:jlapenna@gmail.com"
}

# QueueExecutor is the only supported Codex execution path. Its Console
# broker owns the one rotating subscription lineage; hosted repository
# identities receive no auth-object or refresh-lease grant.
locals {
  codex_central_auth_object = "projects/_/buckets/${google_storage_bucket.codex_auth.name}/objects/jlapenna/agent-lcars/auth.json"
  codex_auth_lease_object   = "projects/_/buckets/${google_storage_bucket.codex_auth.name}/objects/_leases/codex-subscription.json"
  # The Console's own Claude login, read only to check quota at review
  # admission, and the lease that keeps its renewal to one instance.
  claude_quota_login_object = "projects/_/buckets/${google_storage_bucket.codex_auth.name}/objects/claude/quota-login.json"
  claude_quota_lease_object = "projects/_/buckets/${google_storage_bucket.codex_auth.name}/objects/_leases/claude-quota-login.json"
  codex_auth_broker_objects = [
    local.codex_central_auth_object,
    local.codex_auth_lease_object,
    local.claude_quota_login_object,
    local.claude_quota_lease_object,
  ]
}

# The Console is the direct runner's credential broker. It derives the target
# repository from the broker-bound run, while its GCS authority is limited to
# the centrally owned lineage and the one shared lease. It grants no list
# permission and no caller-controlled object selection.
resource "google_storage_bucket_iam_member" "apphosting_codex_auth_broker" {
  bucket = google_storage_bucket.codex_auth.name
  role   = google_project_iam_custom_role.codex_auth_runtime.name
  member = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  condition {
    title       = "apphosting-codex-auth-broker"
    description = "Confines the Console to the central Codex auth.json, the Claude quota login and their leases."
    expression  = join(" || ", [for object in local.codex_auth_broker_objects : "resource.name == \"${object}\""])
  }
}

# Per-repo GitHub App installation tokens for the orchestrator drain (#1204,
# enabling the dormant `DispatchTokenProvider` seam #1197 shipped; #1245
# wired AGENT_LCARS_APP_CLIENT_ID and this secret into apphosting.yaml, live
# since 2026-08-16). Terraform owns the container only - there is no value
# here, and none belongs in this repo or in GitHub Actions secrets. A
# maintainer populates it by hand with the fleet App's private key. This is
# the SAME App and the SAME key the repos' AGENT_LCARS_PRIVATE_KEY Actions
# secrets carry -- this secret is canonical and those are fan-out copies of
# it (#1340 D3 verified that by minting an App JWT from this value: GET /app
# returns app id 4457090, client Iv23liO6X8pLJLcTFzyv). An earlier revision
# of this comment called the two "a separate lineage on purpose"; that was
# the pre-population intent and never what shipped. docs/fleet-credentials.md
# holds the rotation procedure, including the mandatory fan-out loop:
#
#   gcloud secrets versions add AGENT_LCARS_APP_PRIVATE_KEY --data-file=<key.pem>
#
# <key.pem> may be either PEM format GitHub hands you: PKCS1
# (`-----BEGIN RSA PRIVATE KEY-----`, what the App settings page's "Generate
# a private key" button downloads) or PKCS8 (`-----BEGIN PRIVATE KEY-----`).
# github-app-tokens.ts's `parsePrivateKey` accepts both directly (#1276) -- no
# conversion needed before upload.
resource "google_secret_manager_secret" "agent_lcars_app_private_key" {
  secret_id = "AGENT_LCARS_APP_PRIVATE_KEY"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

# Scoped to this ONE secret rather than folded into the apphosting_secrets
# for_each above: that for_each mirrors google_secret_manager_secret.runtime,
# which apphosting.yaml wires as env vars today, and this secret was added
# before apphosting.yaml referenced it. Now that #1245 has wired it in, this
# could be folded into that for_each; kept separate here since nothing else
# requires the refactor. Same grant shape apphosting_secrets uses for e.g.
# AUTH_SECRET (project + secret_id + secretAccessor on the App Hosting
# compute SA).
resource "google_secret_manager_secret_iam_member" "agent_lcars_app_private_key_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_app_private_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

# Dedicated reviewer App's key. The existing secret ID/resource names are
# retained from #3594 to preserve its stored key and deployed grants; Console
# binds this slot as AGENT_LCARS_REVIEWER_APP_PRIVATE_KEY. Authors keep their
# existing identity, while reviews use agent-lcars-reviewer[bot] (#3522).
resource "google_secret_manager_secret" "agent_lcars_author_app_private_key" {
  secret_id = "AGENT_LCARS_AUTHOR_APP_PRIVATE_KEY"
  replication {
    auto {}
  }
  depends_on = [google_project_service.services]
}

resource "google_secret_manager_secret_iam_member" "agent_lcars_author_app_private_key_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_author_app_private_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

# The App Hosting BUILD preparer resolves every apphosting.yaml secret
# reference at rollout time and needs secret METADATA access
# (secretmanager.versions.get, in roles/secretmanager.viewer) on top of the
# runtime accessor above; without it every rollout fails at the preparer with
# fah/misconfigured-secret (observed live 2026-08-16 after #1245 wired this
# secret). The older App Hosting secrets carry the same pair of grants, but
# theirs were made out-of-band by `firebase apphosting:secrets:grantaccess`;
# this one is codified here instead.
resource "google_secret_manager_secret_iam_member" "agent_lcars_app_private_key_viewer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_app_private_key.secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "agent_lcars_app_private_key_version_manager" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_app_private_key.secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}

# The same build-preparer grants for the dedicated reviewer App's key.
resource "google_secret_manager_secret_iam_member" "agent_lcars_author_app_private_key_viewer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_author_app_private_key.secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_secret_manager_secret_iam_member" "agent_lcars_author_app_private_key_version_manager" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.agent_lcars_author_app_private_key.secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}

resource "google_billing_budget" "monthly" {
  billing_account = var.billing_account
  display_name    = "Agent LCARS monthly budget"
  budget_filter { projects = ["projects/${data.google_project.this.number}"] }
  amount {
    specified_amount {
      currency_code = "USD"
      units         = "5"
    }
  }
  dynamic "threshold_rules" {
    for_each = toset([0.5, 0.9, 1.0])
    content { threshold_percent = threshold_rules.value }
  }
  depends_on = [google_project_service.services]
}

# Outline's signed receiver has no Outline API credential. Only this
# signing-secret container is cloud-owned; the host keeps its existing API key.
resource "google_secret_manager_secret_iam_member" "outline_viewer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_OUTLINE_WEBHOOK_SECRET"].secret_id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
}
resource "google_secret_manager_secret_iam_member" "outline_version_manager" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime["AGENT_LCARS_OUTLINE_WEBHOOK_SECRET"].secret_id
  role      = "roles/secretmanager.secretVersionManager"
  member    = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-firebaseapphosting.iam.gserviceaccount.com"
}
