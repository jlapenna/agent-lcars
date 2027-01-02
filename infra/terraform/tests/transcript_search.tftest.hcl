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

run "indexed_text_is_private_and_expires" {
  command = plan
  assert {
    condition = toset([
      for access in google_bigquery_dataset.transcripts.access :
      "${access.role} ${coalesce(access.special_group, access.user_by_email)}"
      ]) == toset([
      "OWNER projectOwners",
      "WRITER firebase-app-hosting-compute@agent-lcars.iam.gserviceaccount.com",
    ])
    error_message = "Only project owners and the Console may read transcript text."
  }
  assert {
    condition = (
      google_bigquery_table.passages.time_partitioning[0].field == "time" &&
      google_bigquery_table.passages.time_partitioning[0].expiration_ms == 7776000000
    )
    error_message = "A passage must expire 90 days after it was written."
  }
}

run "archive_changes_reach_the_console_signed" {
  command = plan
  assert {
    condition = (
      google_storage_notification.session_archive_files.bucket == "agent-lcars-session-archive" &&
      google_storage_notification.session_archive_files.event_types == toset(["OBJECT_FINALIZE", "OBJECT_DELETE"])
    )
    error_message = "The index follows files stored in the archive and deleted from it."
  }
  assert {
    condition = (
      google_service_account.transcript_index_push.account_id == "transcript-index-push" &&
      google_pubsub_subscription.transcript_index.push_config[0].oidc_token[0].audience == google_pubsub_subscription.transcript_index.push_config[0].push_endpoint
    )
    error_message = "The Console accepts only this signer and this audience."
  }
}
