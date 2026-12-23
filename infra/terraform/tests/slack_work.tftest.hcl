mock_provider "google" {
  override_during = plan
  mock_resource "google_pubsub_topic" {
    defaults = { id = "projects/agent-lcars/topics/lcars-slack-wakeups" }
  }
  mock_resource "google_pubsub_subscription" {
    defaults = { id = "projects/agent-lcars/subscriptions/lcars-slack-jlapenna" }
  }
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
run "slack_consumes_only_its_own_subscription" {
  command = plan
  assert {
    condition = (
      google_service_account.slack_work.account_id == "lcars-slack-jlapenna" &&
      google_pubsub_subscription_iam_member.slack_work.member == "serviceAccount:${google_service_account.slack_work.email}" &&
      google_pubsub_subscription_iam_member.slack_work.role == "roles/pubsub.subscriber" &&
      google_pubsub_subscription_iam_member.slack_work.subscription == google_pubsub_subscription.slack_work.id &&
      google_pubsub_subscription.slack_work.topic == google_pubsub_topic.slack_work.id &&
      google_pubsub_topic_iam_member.console_publishes_slack_work.role == "roles/pubsub.publisher"
    )
    error_message = "Slack requires a separate subscription and identity."
  }
}
