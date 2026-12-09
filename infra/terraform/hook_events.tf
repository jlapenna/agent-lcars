# Registered webhook event sources (#3849). The registry's container and the
# Console's read grant are part of google_secret_manager_secret.runtime in
# main.tf; its value is added by the operator, never by Terraform.

# One document per accepted publisher event id makes a repeat a no-op. They
# expire after fourteen days, well past any publisher's retry window.
resource "google_firestore_field" "hook_event_delivery_expiry" {
  project    = var.project_id
  database   = google_firestore_database.dispatch_controller.name
  collection = "hookEventDeliveries"
  field      = "expiresAt"
  ttl_config {}
}

resource "google_monitoring_alert_policy" "hook_event_intake_failed" {
  project      = var.project_id
  display_name = "LCARS hook event intake failed"
  combiner     = "OR"
  conditions {
    display_name = "A verified hook event could not be routed"
    condition_matched_log {
      filter = "resource.type=\"cloud_run_revision\" AND jsonPayload.component=\"lcars-hook-events\" AND jsonPayload.outcome=\"failed\""
    }
  }
  alert_strategy {
    notification_rate_limit { period = "900s" }
    auto_close = "1800s"
  }
  notification_channels = [google_monitoring_notification_channel.alert_email.name]
  documentation {
    mime_type = "text/markdown"
    content   = <<-EOT
      A signed event from a registered hook source reached the Console but
      could not be recorded or routed, so the publisher was answered 503.
      Publishers retry with the same event id, which is routed once. Read the
      Console lcars-hook-events outcome for the source and error name, then
      check Firestore and the agent-event-deliveries topic. Rejected callers
      (unauthorized, invalid, rate_limited) are not failures and do not page.
      Owner: jlapenna. Inspect the deployed filter and natural outcomes; do
      not post a synthetic event to test this alert.
    EOT
  }
  depends_on = [google_project_service.services]
}
