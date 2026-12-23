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
run "slack_installation_is_readable_by_the_console_only_as_a_container" {
  command = plan
  assert {
    condition = (
      google_secret_manager_secret.runtime["AGENT_LCARS_SLACK"].secret_id == "AGENT_LCARS_SLACK" &&
      google_secret_manager_secret_iam_member.apphosting_secrets["AGENT_LCARS_SLACK"].role == "roles/secretmanager.secretAccessor"
    )
    error_message = "The Console must be able to read the Slack installation it verifies signatures against."
  }
}
