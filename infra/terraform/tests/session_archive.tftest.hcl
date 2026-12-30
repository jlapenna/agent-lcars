mock_provider "google" {
  override_during = plan
  mock_resource "google_service_account" {
    defaults = {
      email = "mock-service-account@agent-lcars.iam.gserviceaccount.com"
      name  = "projects/agent-lcars/serviceAccounts/mock-service-account@agent-lcars.iam.gserviceaccount.com"
    }
  }
}
mock_provider "google-beta" {
  override_during = plan
}
variables {
  billing_account = "000000-000000-000000"
  alert_email     = "test@example.com"
}

run "transcripts_are_private_and_deleted_on_time" {
  command = plan
  assert {
    condition     = google_storage_bucket.session_archive.uniform_bucket_level_access && google_storage_bucket.session_archive.public_access_prevention == "enforced"
    error_message = "The archive must be private with uniform access."
  }
  assert {
    condition     = !google_storage_bucket.session_archive.versioning[0].enabled && google_storage_bucket.session_archive.soft_delete_policy[0].retention_duration_seconds == 0
    error_message = "A deleted transcript must not stay recoverable."
  }
  assert {
    condition = (
      length(google_storage_bucket.session_archive.lifecycle_rule) == 2 &&
      one(google_storage_bucket.session_archive.lifecycle_rule[0].condition).days_since_custom_time == 90 &&
      one(google_storage_bucket.session_archive.lifecycle_rule[1].condition).age == 120 &&
      alltrue([for rule in google_storage_bucket.session_archive.lifecycle_rule : one(rule.action).type == "Delete"])
    )
    error_message = "Transcripts are deleted 90 days after the session's last activity, or 120 days after upload without a stamp."
  }
}

run "a_host_can_neither_read_nor_reach_another_hosts_transcripts" {
  command = plan
  assert {
    condition     = toset(google_project_iam_custom_role.session_archive_host_upload.permissions) == toset(["storage.objects.create", "storage.objects.delete"])
    error_message = "The host upload role must not read or list."
  }
  assert {
    condition = alltrue([
      for host in var.agent_event_delivery_hosts :
      google_storage_bucket_iam_member.agent_events_host_session_archive[host].bucket == "agent-lcars-session-archive" &&
      google_storage_bucket_iam_member.agent_events_host_session_archive[host].condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/agent-lcars-session-archive/objects/hosts/${host}/\")"
    ])
    error_message = "Each host may write only its own folder. The trailing slash keeps one host's name from matching another's."
  }
  assert {
    condition = (
      google_storage_bucket_iam_member.archive_worf_openclaw.bucket == "agent-lcars-session-archive" &&
      google_storage_bucket_iam_member.archive_worf_openclaw.condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/agent-lcars-session-archive/objects/hosts/worf-openclaw/\")"
    )
    error_message = "OpenClaw on worf may write only its own folder, not worf's."
  }
}

run "hosts_and_runners_hold_separate_transcript_access" {
  command = plan
  assert {
    condition     = google_storage_bucket_iam_member.host_telemetry_shared_copies.bucket == "agent-lcars-session-transcripts" && google_storage_bucket_iam_member.host_telemetry_shared_copies.condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/agent-lcars-session-transcripts/objects/cli-consented-v1/\")"
    error_message = "Host telemetry may reach only the consented seven-day copies, never runner transcripts."
  }
  assert {
    condition     = google_project_iam_custom_role.transcript_bucket_settings.permissions == toset(["storage.buckets.get"])
    error_message = "Reading a bucket's settings must not include listing its objects."
  }
  assert {
    condition     = google_storage_bucket_iam_member.writer_session_archive.condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/agent-lcars-session-archive/objects/runs/\")"
    error_message = "Runners may write only the archive's runs folder."
  }
  assert {
    condition     = google_project_iam_member.host_telemetry_firestore.role == "roles/datastore.user" && google_project_iam_member.host_telemetry_firestore.condition[0].expression == "resource.name == \"projects/agent-lcars/databases/${google_firestore_database.default.name}\""
    error_message = "Host telemetry may use only the default Firestore database."
  }
}
