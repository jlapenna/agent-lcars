# A wakeup carries the route and thread address only. The subscriber has
# to authenticate to the Work API to obtain the latest public projection.
resource "google_pubsub_topic" "slack_work" {
  name       = "lcars-slack-wakeups"
  depends_on = [google_project_service.services]
}

resource "google_pubsub_subscription" "slack_work" {
  name                       = "lcars-slack-jlapenna"
  topic                      = google_pubsub_topic.slack_work.id
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"
  expiration_policy {
    ttl = ""
  }
}

resource "google_pubsub_topic_iam_member" "console_publishes_slack_work" {
  topic      = google_pubsub_topic.slack_work.id
  role       = "roles/pubsub.publisher"
  member     = "serviceAccount:firebase-app-hosting-compute@${var.project_id}.iam.gserviceaccount.com"
  depends_on = [google_firebase_project.this]
}

resource "google_service_account" "slack_work" {
  account_id   = "lcars-slack-jlapenna"
  display_name = "Private jlapenna Slack Work adapter"
}

resource "google_pubsub_subscription_iam_member" "slack_work" {
  subscription = google_pubsub_subscription.slack_work.id
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.slack_work.email}"
}

output "slack_work_subscription" { value = google_pubsub_subscription.slack_work.id }
output "slack_work_service_account" { value = google_service_account.slack_work.email }
