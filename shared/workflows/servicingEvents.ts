/**
 * Workflow triggers about a loan or a rental the customer already holds: a
 * payment came in or was missed, a balloon or a lease is running out, a tenant
 * asked for a repair, a guest left.
 *
 * What these workflows send goes to a borrower, tenant or guest who is owed it
 * whatever the state of the customer's own bill. So they keep running while the
 * account is read-only, like statements, receipts and autopay (founder ruling,
 * server/services/borrower/servicingPhase.ts). Every other workflow is the
 * customer's own outreach or deal work and is held until the account is back.
 */
import type { WorkflowTriggerEvent } from "@shared/schema";

export const SERVICING_WORKFLOW_EVENTS: readonly WorkflowTriggerEvent[] = [
  "payment.received",
  "payment.missed",
  "note.balloon_approaching",
  "note.ltv_alert",
  "note.insurance_expiring_60d",
  "note.escrow_shortfall",
  "note.reperforming_threshold",
  "rent.received",
  "maintenance.request_received",
  "lease.renewal_countdown_60d",
  "lease.expiring_60d",
  "reservation.checkout",
];
