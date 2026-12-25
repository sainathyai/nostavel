# ---------------------------------------------------------------------------
# Watching the environment access gate (NOS-62)
# ---------------------------------------------------------------------------
# A SEPARATE FILE, ON PURPOSE. This could sit in observability.tf beside the
# Error Reporting API, and the reason it does not is practical: NOS-56 is in
# review with its own additions to the end of that file, and two branches
# appending to one file is a merge conflict for the owner over nothing. The
# resource it needs - the owner's notification channel - lives in scheduler.tf
# and is shared, so nothing here is a copy.
#
# WHAT THE ALARM IS FOR. The gate now throttles failed password attempts
# (src/lib/gate-throttle.ts), which answers "is the attack slowed". It does not
# answer "does anyone know it happened". NOS-62 criterion 3 asks for something
# the owner actually looks at rather than request logs read after the fact, and
# email is what this project already has.
#
# WHY IT KEYS ON `gate.locked` AND NOT ON `gate.refused`. A refusal is one wrong
# password: the owner mistyping theirs produces one, and alerting on it would
# teach the owner to ignore the alert. `gate.locked` is written only when a
# source crosses the failure limit, once per lock per instance rather than once
# per request, so it means "somebody is working at this" and nothing else.
#
# The app writes the line whether or not this policy exists, so the gate is no
# worse off until a `terraform apply` - the same bargain as observability.tf.
resource "google_monitoring_alert_policy" "gate_locked" {
  display_name = "${var.service_name}: too many failed access attempts"
  combiner     = "OR"

  documentation {
    content = join(" ", [
      "Someone is guessing the environment access password and has been locked out for the window.",
      "The log entry attached to this alert carries the source and the path; the password that was tried is never recorded.",
      "If this is you: the lock only applies to wrong passwords, so the correct one still gets you in immediately.",
      "If it is not: the password is in Secret Manager as ACCESS_PASSWORD and rotating it is step 9 of docs/runbooks/bootstrap-uat.md.",
      "A sustained attempt is also a bill, because every request is billed on this platform - check the Cloud Run request count before deciding it is harmless.",
    ])
    mime_type = "text/markdown"
  }

  conditions {
    display_name = "access gate locked a source out"

    # The entry itself, so the notification carries the source and path with it.
    # `log-contract.test.ts` reads this filter and fails if the app stops
    # writing the event, which is what stops a rename from silently unhooking
    # the alarm.
    condition_matched_log {
      filter = <<-EOT
        resource.type="cloud_run_revision"
        resource.labels.service_name="${var.service_name}"
        jsonPayload.event="gate.locked"
      EOT
    }
  }

  notification_channels = [google_monitoring_notification_channel.owner_email.id]

  alert_strategy {
    # Required by Google for a matched-log condition, and 300s is their minimum.
    # One mail per five minutes during an attack rather than one per lock.
    notification_rate_limit {
      period = "300s"
    }
    auto_close = "604800s"
  }
}
