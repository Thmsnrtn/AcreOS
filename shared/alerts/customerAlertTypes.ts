/**
 * Which `system_alerts` rows a CUSTOMER may read, dismiss or resolve.
 *
 * `system_alerts` is one table for two audiences. Portfolio alerts are written
 * for the customer; churn scores, unit costs, refund requests, support
 * escalations and job failures are written for AcreOS's founder, and many of
 * those are stamped with the customer's own `organization_id`. The customer
 * reads used to filter on org and status only, so a customer's Today page
 * showed "Churn risk: Acme LLC … 78/100", and Dismiss removed the row from the
 * founder's list.
 *
 * DEFAULT DENY: a type that is not listed here is founder-only. A type belongs
 * here only when its title and message are written TO the customer.
 * `tests/unit/customerAlertsAreDefaultDeny.test.ts` derives every type the
 * server writes and fails when one is in neither this list nor its register of
 * founder-only types.
 */
export const CUSTOMER_ALERT_TYPES = [
  // Portfolio health (services/portfolioHealth.ts)
  "note_overdue",
  "stale_leads",
  "stuck_deals",
  "stale_avm",
  // An active lease whose end date passed (services/leaseExpiryDetector.ts)
  "lease_ended_undecided",
  // A lease still running on a property marked sold (same file)
  "lease_property_sold",
  // Tax certificates (jobs/redemptionClockRefresh.ts)
  "redemption_clock_30d",
  "redemption_clock_90d",
  "redemption_clock_threshold",
  "cert_redemption_60d",
  "cert_foreclosure_eligible",
  // The customer's own book (services/alerting.ts rules, financeAgent.ts,
  // propertyVisionReimaging.ts, communications.ts)
  "revenue_drop",
  "mass_delinquency",
  "low_credits",
  "conversion_drop",
  "high_churn_risk", // "High Portfolio Risk": notes at risk, not AcreOS churn
  "finance_delinquency",
  "vision_change_detected",
  "direct_mail_failure",
  // Addressed to the customer about their account
  "trial_ending",
  "external_outage",
  "legal_hold_placed", // the same fact the in-app legal-hold banner shows
  "periodic_statement_blocked_no_org_identity",
  // Their own Stripe account and their book came apart (services/lenderStripeNotices.ts)
  "stripe_payment_not_recorded",
  "autopay_stopped_stripe_disconnected",
  "marketplace_bid",
  "marketplace_bid_response",
  // Posted by the customer's own support chat (ai/supportAgent.ts)
  "proactive_outreach",
] as const;

/**
 * `send_proactive_warning` in the customer's own support chat lets the model
 * name the TYPE, so no list can hold it. Its title always starts with this fixed
 * text, which no other writer uses; that is what marks the row as the customer's.
 */
export const SUPPORT_CHAT_WARNING_TITLE_PREFIX = "Proactive Warning: ";

/** `lead_aging_<leadId>`: one type per aging lead (services/alerting.ts). */
export const CUSTOMER_ALERT_TYPE_PATTERN = "^lead_aging_[0-9]+$";
