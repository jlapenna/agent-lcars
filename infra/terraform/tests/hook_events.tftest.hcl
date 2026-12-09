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
run "hook_source_registry_is_readable_by_the_console_only_as_a_container" {
  command = plan
  assert {
    condition = (
      google_secret_manager_secret.runtime["AGENT_LCARS_HOOK_SOURCES"].secret_id == "AGENT_LCARS_HOOK_SOURCES" &&
      google_secret_manager_secret_iam_member.apphosting_secrets["AGENT_LCARS_HOOK_SOURCES"].role == "roles/secretmanager.secretAccessor"
    )
    error_message = "The Console must be able to read the hook source registry it verifies signatures against."
  }
}
run "hook_event_ids_expire_in_the_dispatch_database" {
  command = plan
  assert {
    condition = (
      google_firestore_field.hook_event_delivery_expiry.database == google_firestore_database.dispatch_controller.name &&
      google_firestore_field.hook_event_delivery_expiry.collection == "hookEventDeliveries" &&
      google_firestore_field.hook_event_delivery_expiry.field == "expiresAt" &&
      length(google_firestore_field.hook_event_delivery_expiry.ttl_config) == 1
    )
    error_message = "Accepted hook event ids must expire, in the isolated dispatch database."
  }
}
