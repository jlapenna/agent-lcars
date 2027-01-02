# Search across archived transcripts (docs/transcript-search.md).
#
# Cloud Storage announces each file stored in the session archive or deleted from
# it; Pub/Sub pushes the announcement to the Console, which brings BigQuery in
# step.

data "google_storage_project_service_account" "this" {
  project    = var.project_id
  depends_on = [google_project_service.services]
}

resource "google_pubsub_topic" "session_archive_files" {
  name                       = "session-archive-files"
  message_retention_duration = "604800s"
  depends_on                 = [google_project_service.services]
}

resource "google_pubsub_topic_iam_member" "storage_announces_archive_files" {
  topic  = google_pubsub_topic.session_archive_files.id
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:${data.google_storage_project_service_account.this.email_address}"
}

resource "google_storage_notification" "session_archive_files" {
  bucket         = google_storage_bucket.session_archive.name
  topic          = google_pubsub_topic.session_archive_files.id
  payload_format = "JSON_API_V1"
  event_types    = ["OBJECT_FINALIZE", "OBJECT_DELETE"]
  depends_on     = [google_pubsub_topic_iam_member.storage_announces_archive_files]
}

# Signs the deliveries. It holds no role: the Console checks who signed.
resource "google_service_account" "transcript_index_push" {
  account_id   = "transcript-index-push"
  display_name = "Transcript index deliveries to the Console"
}

resource "google_pubsub_subscription" "transcript_index" {
  name  = "transcript-index"
  topic = google_pubsub_topic.session_archive_files.id

  # A 128 MB transcript takes minutes, and a busy Console answers 429.
  ack_deadline_seconds       = 600
  message_retention_duration = "604800s"
  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }
  expiration_policy {
    ttl = ""
  }
  push_config {
    push_endpoint = "https://lcars.jlapenna.net/api/control-plane/transcript-index"
    oidc_token {
      service_account_email = google_service_account.transcript_index_push.email
      audience              = "https://lcars.jlapenna.net/api/control-plane/transcript-index"
    }
  }
}

# Transcript text. The access list is exhaustive, which removes the project
# editors and viewers that BigQuery adds to a dataset by default.
resource "google_bigquery_dataset" "transcripts" {
  dataset_id  = "transcripts"
  location    = "US"
  description = "Text of archived agent sessions, for search. Rebuilt from the session archive."

  access {
    role          = "OWNER"
    special_group = "projectOwners"
  }
  access {
    role          = "WRITER"
    user_by_email = "firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  }
  # Deleted text stays recoverable for the shortest time BigQuery allows.
  max_time_travel_hours = "48"
  depends_on            = [google_project_service.services]
}

resource "google_bigquery_table" "passages" {
  dataset_id          = google_bigquery_dataset.transcripts.dataset_id
  table_id            = "passages"
  deletion_protection = false
  clustering          = ["session", "file"]

  # By when the passage was written, which is never after the transcript's own
  # 90 days began.
  time_partitioning {
    type          = "DAY"
    field         = "time"
    expiration_ms = 90 * 24 * 60 * 60 * 1000
  }

  schema = jsonencode([
    { name = "session", type = "STRING", mode = "REQUIRED" },
    { name = "file", type = "STRING", mode = "REQUIRED" },
    { name = "revision", type = "INTEGER", mode = "REQUIRED" },
    { name = "position", type = "INTEGER", mode = "REQUIRED" },
    { name = "part", type = "INTEGER", mode = "REQUIRED" },
    { name = "time", type = "TIMESTAMP", mode = "REQUIRED" },
    { name = "agent", type = "STRING", mode = "REQUIRED" },
    { name = "place", type = "STRING", mode = "REQUIRED" },
    { name = "subagent", type = "BOOLEAN", mode = "REQUIRED" },
    { name = "kind", type = "STRING", mode = "REQUIRED" },
    { name = "tool", type = "STRING", mode = "NULLABLE" },
    { name = "call", type = "STRING", mode = "NULLABLE" },
    { name = "text", type = "STRING", mode = "REQUIRED" },
  ])
}

resource "google_project_iam_member" "console_runs_bigquery_jobs" {
  project    = var.project_id
  role       = "roles/bigquery.jobUser"
  member     = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  depends_on = [google_firebase_project.this]
}

# BigQuery keeps the text of an insert in its job history for 180 days. The
# Console erases each such job once it is done.
resource "google_project_iam_custom_role" "bigquery_job_erasure" {
  role_id     = "bigqueryJobErasure"
  title       = "BigQuery job erasure"
  description = "Delete the record of a finished BigQuery job."
  permissions = ["bigquery.jobs.delete"]
}

resource "google_project_iam_member" "console_erases_bigquery_jobs" {
  project    = var.project_id
  role       = google_project_iam_custom_role.bigquery_job_erasure.name
  member     = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  depends_on = [google_firebase_project.this]
}

resource "google_firestore_field" "transcript_index_file_expiry" {
  project    = var.project_id
  database   = google_firestore_database.dispatch_controller.name
  collection = "transcriptIndexFiles"
  field      = "expiresAt"
  ttl_config {}
}

resource "google_monitoring_alert_policy" "transcript_index_behind" {
  project      = var.project_id
  display_name = "Transcript index is behind"
  combiner     = "OR"
  conditions {
    display_name = "An archived file has waited two hours to be indexed"
    condition_threshold {
      filter          = "metric.type=\"pubsub.googleapis.com/subscription/oldest_unacked_message_age\" AND resource.type=\"pubsub_subscription\" AND resource.label.subscription_id=\"${google_pubsub_subscription.transcript_index.name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 7200
      duration        = "600s"
      aggregations {
        alignment_period   = "300s"
        per_series_aligner = "ALIGN_MAX"
      }
    }
  }
  alert_strategy {
    auto_close = "1800s"
  }
  notification_channels = [google_monitoring_notification_channel.alert_email.name]
  documentation {
    mime_type = "text/markdown"
    content   = <<-EOT
      Transcript search is missing recent sessions. The archive itself is
      unaffected. Read the Console's `lcars-transcript-index` log entries: a
      `failed` outcome names the error, and only 429 answers mean it is catching
      up. Pub/Sub delivers again for seven days; after that, publish the file's
      announcement again to index it. Owner: jlapenna.
    EOT
  }
  depends_on = [google_project_service.services]
}
