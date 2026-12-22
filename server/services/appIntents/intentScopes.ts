/**
 * server/services/appIntents/intentScopes.ts — WHICH DOOR AND WHICH SCOPE.
 *
 * Extracted from `catalog.ts` on 2026-08-19 so `ai/tools.ts` can ENFORCE the
 * scope each intent declares. It could not before: `catalog.ts` imports
 * `executeTool` from `tools.ts`, so `tools.ts` importing `catalog.ts` back
 * would be a cycle, and the declarations sat in a module the chokepoint could
 * not see. That is the whole reason `requiredScope` was authoritative-looking
 * and enforced nowhere on the Pax path — the second law in CLAUDE.md, one more
 * time: authoritative semantics without production adoption is not canonical.
 *
 * This module imports TYPES ONLY, so it is a leaf and both sides can have it.
 * There is exactly one table; `catalog.ts` registers from it and
 * `ai/tools.ts` gates on it.
 */
import type { Scope } from "../../middleware/roleScope";
import type { CustomerDoor } from "./registry";

/**
 * Per-tool metadata the legacy toolDefinitions did not carry: which of the five
 * customer-nav doors the capability lives behind, and which permission-ladder
 * scope it requires (null = read-only / no gate). Approval requirement is read
 * from the existing APPROVAL_REQUIRED_TOOLS set so there is one source of truth
 * for that too.
 *
 * Door assignment follows the five-door content model (CLAUDE.md):
 *   today   — overview, dashboards, tasks, follow-ups, context, memory
 *   map     — properties/parcels, enrichment, comps, research, web/skip-trace
 *   deals   — leads, deals, offers, outreach, MLS, connectors/automation
 *   finance — notes, amortization, cashflow, ROI, Stripe payments
 *   pax     — Pax-native meta capabilities (sub-agents)
 */
export const INTENT_META: Record<string, { door: CustomerDoor; scope: Scope | null }> = {
  // ── Today ──────────────────────────────────────────────────────────────
  get_system_context: { door: "today", scope: null },
  get_dashboard_stats: { door: "today", scope: null },
  get_tasks: { door: "today", scope: null },
  create_task: { door: "today", scope: "deal_write" },
  update_task: { door: "today", scope: "deal_write" },
  complete_task: { door: "today", scope: "deal_write" },
  schedule_followup: { door: "today", scope: "deal_write" },
  schedule_follow_up: { door: "today", scope: "deal_write" },
  remember_fact: { door: "today", scope: null },
  recall_facts: { door: "today", scope: null },

  // ── Map (properties / parcels / research) ────────────────────────────────
  get_properties: { door: "map", scope: "deal_read" },
  get_property_details: { door: "map", scope: "deal_read" },
  create_property: { door: "map", scope: "deal_write" },
  update_property: { door: "map", scope: "deal_write" },
  extract_properties_from_text: { door: "map", scope: "deal_write" },
  create_properties_batch: { door: "map", scope: "deal_write" },
  research_property: { door: "map", scope: "deal_read" },
  get_property_enrichment: { door: "map", scope: "deal_read" },
  run_comps_analysis: { door: "map", scope: "deal_read" },
  run_comps: { door: "map", scope: "deal_read" },
  browse_web: { door: "map", scope: "deal_read" },
  browse_search: { door: "map", scope: "deal_read" },
  propstream_lookup: { door: "map", scope: "deal_read" },
  propstream_comps: { door: "map", scope: "deal_read" },
  // tenant_pii_write, NOT deal_read — corrected 2026-08-19. The SAME operation
  // through its REST door (`POST /api/skip-traces`, routes-leads.ts) requires
  // `tenant_pii_write` plus a purpose (FCRA §1681b(a)(2) (written_consent) or §1681b(a)(3) (collection, legitimate_business_need, account_review)),
  // a justification and a current annual FCRA attestation, and persists a `skip_traces` row explicitly
  // for "class-action defense audit trail". Declared here as `deal_read`, the
  // weakest scope in the ladder, it was reachable by `member`, `va`, `viewer`
  // and `intern` — none of whom hold `tenant_pii_write`. A consumer-report
  // lookup is not a deal read. (Pax refuses this tool outright regardless; see
  // the FCRA gate in ai/tools.ts. The scope is corrected because the
  // declaration is read by more than one consumer and must be true.)
  batch_leads_skip_trace: { door: "map", scope: "tenant_pii_write" },
  search_mls_listings: { door: "map", scope: "deal_read" },
  get_mls_comps: { door: "map", scope: "deal_read" },
  search_drive: { door: "map", scope: "deal_read" },
  get_drive_file: { door: "map", scope: "deal_read" },

  // ── Deals (leads / deals / offers / outreach / automation) ───────────────
  get_leads: { door: "deals", scope: "deal_read" },
  get_lead_details: { door: "deals", scope: "deal_read" },
  update_lead_status: { door: "deals", scope: "deal_write" },
  create_lead: { door: "deals", scope: "deal_write" },
  get_pipeline_summary: { door: "deals", scope: "deal_read" },
  get_deals: { door: "deals", scope: "deal_read" },
  create_deal: { door: "deals", scope: "deal_write" },
  update_deal: { door: "deals", scope: "deal_write" },
  generate_offer: { door: "deals", scope: "deal_read" },
  generate_offer_letter: { door: "deals", scope: "deal_write" },
  draft_offer: { door: "deals", scope: "deal_write" },
  get_stale_leads: { door: "deals", scope: "deal_read" },
  draft_outreach_message: { door: "deals", scope: "comms_read" },
  send_email: { door: "deals", scope: "comms_write" },
  send_sms: { door: "deals", scope: "comms_write" },
  search_gmail: { door: "deals", scope: "comms_read" },
  send_gmail: { door: "deals", scope: "comms_write" },
  send_slack_message: { door: "deals", scope: "comms_write" },
  list_calendar_events: { door: "deals", scope: "comms_read" },
  create_calendar_event: { door: "deals", scope: "comms_write" },
  trigger_zapier: { door: "deals", scope: "comms_write" },
  trigger_make: { door: "deals", scope: "comms_write" },

  // ── Finance (notes / amortization / cashflow / ROI / payments) ───────────
  get_notes: { door: "finance", scope: "financial_read" },
  // Note acquisitions (N6): the REST routes are ownerOrAdmin; financial_* is the
  // nearest scope the ladder has (the T7 precedent for the same route class).
  get_note_acquisitions: { door: "finance", scope: "financial_read" },
  get_note_acquisition: { door: "finance", scope: "financial_read" },
  get_note_delinquency_ladder: { door: "finance", scope: "financial_read" },
  get_note_workout_analysis: { door: "finance", scope: "financial_read" },
  get_note_origination_records: { door: "finance", scope: "financial_read" },
  get_creative_finance_decision: { door: "finance", scope: "financial_read" },
  structure_creative_finance_terms: { door: "finance", scope: "financial_read" },
  record_creative_finance_decision_change: { door: "finance", scope: "financial_write" },
  move_note_acquisition_stage: { door: "finance", scope: "financial_write" },
  // The servicing-arrangement PATCH is ownerOrAdmin; financial_write is the
  // nearest scope the ladder has, and the tool additionally waits for a tap.
  set_note_servicing_arrangement: { door: "finance", scope: "financial_write" },
  // Tax certificates (T7): the REST routes are owner/admin; financial_* is the nearest scope
  // the ladder has (owner/admin/bookkeeper write; member/accountant read).
  get_tax_certificates: { door: "finance", scope: "financial_read" },
  get_tax_certificate: { door: "finance", scope: "financial_read" },
  get_tax_certificate_clock: { door: "finance", scope: "financial_read" },
  get_tax_certificate_ledger: { door: "finance", scope: "financial_read" },
  record_tax_ledger_entry: { door: "finance", scope: "financial_write" },
  // Buy-and-hold rentals: ledger/lease reads are financial_read; the tenant
  // list is tenant_pii_read — a PII scope, so the chokepoint refuses even an
  // unidentified caller who lacks it (the strictest existing handling). The
  // two record changes are financial_write, the REST doors' own class.
  get_rent_roll: { door: "finance", scope: "financial_read" },
  get_rental_leases: { door: "finance", scope: "financial_read" },
  get_tenants: { door: "finance", scope: "tenant_pii_read" },
  get_lease_ledger: { door: "finance", scope: "financial_read" },
  get_rental_underwriting_decision: { door: "finance", scope: "financial_read" },
  // Short-term-rental reads: stays, occupancy/ADR/RevPAR and the recorded STR decision — the rentals ledger, so the finance door.
  get_str_stays: { door: "finance", scope: "financial_read" },
  get_str_performance: { door: "finance", scope: "financial_read" },
  get_str_underwriting_decision: { door: "finance", scope: "financial_read" },
  get_property_performance: { door: "finance", scope: "financial_read" },
  record_rent_payment: { door: "finance", scope: "financial_write" },
  generate_scheduled_rent_charges: { door: "finance", scope: "financial_write" },
  // Wholesale (promised c): the deal desk is the deals door; reads deal_read, the buyer-reply record deal_write.
  get_wholesale_buy_box: { door: "deals", scope: "deal_read" },
  get_wholesale_triage: { door: "deals", scope: "deal_read" },
  get_wholesale_buyers: { door: "deals", scope: "deal_read" },
  get_wholesale_buyer_matches: { door: "deals", scope: "deal_read" },
  get_wholesale_assignments: { door: "deals", scope: "deal_read" },
  get_commission_summary: { door: "finance", scope: "financial_read" },
  get_wholesale_decision: { door: "deals", scope: "deal_read" },
  get_wholesale_disposition_packet: { door: "deals", scope: "deal_read" },
  get_wholesale_blasts: { door: "deals", scope: "deal_read" },
  record_buyer_blast_response: { door: "deals", scope: "deal_write" },
  // Land tools: the passport is a parcel read (map door, like the property
  // reads); listings are disposition records (deals door); the payoff quote
  // is a finance read on the serviced-note book.
  get_parcel_passport: { door: "map", scope: "deal_read" },
  get_land_listings: { door: "deals", scope: "deal_read" },
  get_land_listing: { door: "deals", scope: "deal_read" },
  get_listing_paste_text: { door: "deals", scope: "deal_read" },
  get_land_payoff_quote: { door: "finance", scope: "financial_read" },
  mark_land_listing_listed: { door: "deals", scope: "deal_write" },
  // Fix-and-flip rehabs: project/analysis reads are financial_read; the
  // holding-cost append and the (ask-before) exit/realized record are
  // financial_write, the REST doors' own class.
  get_rehab_projects: { door: "finance", scope: "financial_read" },
  get_rehab_detail: { door: "finance", scope: "financial_read" },
  get_flip_analysis: { door: "finance", scope: "financial_read" },
  append_holding_cost_entry: { door: "finance", scope: "financial_write" },
  record_exit_facts: { door: "finance", scope: "financial_write" },
  // Lease / commercial family on the shared lease base: abstract, steps and
  // CAM reads are financial_read (no tenant PII is shaped by any of them, so
  // none takes the tenant-records scope); the one record change — a tenant
  // sales report, the sales-report route's own write class — is
  // financial_write.
  get_lease_abstract: { door: "finance", scope: "financial_read" },
  get_lease_rent_steps: { door: "finance", scope: "financial_read" },
  get_lease_cam_status: { door: "finance", scope: "financial_read" },
  // Subdivision family (subdivider + developer): reads of what is recorded for
  // one parent parcel. Permits and the decision desk are deal reads; the lot
  // pricing grid is asking-price data, so a financial read.
  get_permit_gates: { door: "map", scope: "deal_read" },
  get_subdivision_decision: { door: "deals", scope: "deal_read" },
  get_lot_pricing: { door: "finance", scope: "financial_read" },
  // A change to a saved subdivision plan's status, name or notes: a deal write, like the permit gates it sits beside.
  record_subdivision_plan_change: { door: "map", scope: "deal_write" },
  record_tenant_sales_report: { door: "finance", scope: "financial_write" },
  calculate_amortization: { door: "finance", scope: "financial_read" },
  get_cashflow_summary: { door: "finance", scope: "financial_read" },
  calculate_roi: { door: "finance", scope: "financial_read" },
  calculate_payment_schedule: { door: "finance", scope: "financial_read" },
  get_stripe_customer: { door: "finance", scope: "financial_read" },
  list_stripe_payments: { door: "finance", scope: "financial_read" },
  create_stripe_payment_link: { door: "finance", scope: "financial_write" },

  // ── Pax (agent-native meta capabilities) ─────────────────────────────────
  spawn_subagent: { door: "pax", scope: null },
  // Andrei E5 — general land-knowledge retrieval (read-only; no parcel writes).
  retrieve_land_knowledge: { door: "pax", scope: null },

  // ── Account reads (Stage 2, 2026-10-07) ──────────────────────────────────
  // Credits are money on the account → financial_read, the scope Billing's own
  // reads require. Prices are the public price list applied to the org's own
  // send rails → no gate. Campaigns, replies and sending identity are message
  // history/config → comms_read. Team activity is an audit read → audit_read
  // (owner / admin / attorney), so a VA cannot read what the owner did.
  get_credits: { door: "finance", scope: "financial_read" },
  quote_outbound_cost: { door: "deals", scope: null },
  get_campaigns: { door: "deals", scope: "comms_read" },
  get_inbox_replies: { door: "deals", scope: "comms_read" },
  get_sending_identity_status: { door: "deals", scope: "comms_read" },
  get_team_activity: { door: "today", scope: "audit_read" },
  get_plan_limits: { door: "today", scope: null },
  get_finance_summary: { door: "finance", scope: "financial_read" },
  get_product_facts: { door: "pax", scope: null },
  // Anyone in the org may ask for a person.
  escalate_to_support: { door: "pax", scope: null },
};

/**
 * Scopes that carry consumer-report / tenant-PII authority. A caller the tool
 * chokepoint cannot IDENTIFY is refused these outright — the other scopes fall
 * back to "an org-level automation may act as the org", which is wrong for PII
 * and fine for a lead status update.
 */
export const PII_SCOPES: ReadonlySet<Scope> = new Set<Scope>([
  "tenant_pii_read",
  "tenant_pii_write",
]);

/** The scope an intent declares, or null when it needs none. */
export function scopeForIntent(name: string): Scope | null {
  return INTENT_META[name]?.scope ?? null;
}
