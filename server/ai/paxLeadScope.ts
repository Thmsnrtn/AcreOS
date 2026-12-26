/**
 * A person limited to the leads assigned to them is limited through Pax too.
 *
 * REST holds an assigned-only person to their own leads on every list, by-id
 * route and write. Pax read the whole organization's leads for the same
 * person: a VA with 20 assigned leads could ask for all 3,000 with phone
 * numbers, and change any of them by number.
 *
 * Every tool is classified here, and `executeTool` reads the class BEFORE
 * anything else happens — before an ask is parked, before a read. The rule is
 * enforced in code whatever the model asks for; nothing here is prompt text.
 *
 *   none      returns and changes no lead (with the reason);
 *   new_lead  makes a lead from what the person typed, and returns only that;
 *   scoped    reaches leads. `leadIds` are the leads the call names: one
 *             outside the person's scope is answered in the words a lead that
 *             does not exist gets. `sendsTo` is a raw address the call would
 *             write to. `narrowsRead` means the case passes the scope into its
 *             read, so rows and counts cover the person's leads only.
 *
 * A tool with no entry is refused for an assigned-only person, so a new tool
 * fails closed at runtime, and it fails paxAssignedOnlyLeads*.test.ts, which
 * holds this table to the tool list and runs every tool against a real
 * database as an assigned-only person.
 */
import { and, inArray, eq, isNull, sql } from "drizzle-orm";
import { leads } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { db } from "../db";
import { storage } from "../storage";
import { leadIdsInScope, type AssignedLeadScope } from "../storage/leadScope";

type ToolArgs = Record<string, unknown>;

export type PaxLeadRule =
  | { kind: "none" | "new_lead"; why: string }
  | {
      kind: "scoped";
      leadIds?: (args: ToolArgs) => unknown[];
      sendsTo?: (args: ToolArgs) => { email?: unknown; phone?: unknown };
      narrowsRead?: true;
    };

const none = (why: string): PaxLeadRule => ({ kind: "none", why });

const NO_LEAD_FIELD = "its records hold no lead: no name, contact detail, status or count of one";
const PROPERTY_ROW = "a property row, the same one the property page serves; a lead appears in it only as an id";
const DEAL_ROW = "a deal row, the same one the Deals door serves; no lead is read or changed";
const ARITHMETIC = "arithmetic on the figures given";
const OUTSIDE_SYSTEM = "reads or writes a system outside Eighty Chains on the account's own connection, not the lead table";
const PARCEL_RESEARCH = "public parcel, sales or web data about land";

/** The lead a task is attached to, when it is attached to one. */
const taskLead = (type: unknown, id: unknown): unknown[] =>
  typeof type === "string" && type.trim().toLowerCase() === "lead" ? [id] : [];

export const PAX_LEAD_RULES: Readonly<Record<string, PaxLeadRule>> = {
  // ── Leads themselves ─────────────────────────────────────────────────────
  get_leads: { kind: "scoped", narrowsRead: true },
  get_stale_leads: { kind: "scoped", narrowsRead: true },
  get_pipeline_summary: { kind: "scoped", narrowsRead: true },
  get_lead_details: { kind: "scoped", leadIds: (a) => [a.lead_id] },
  update_lead_status: { kind: "scoped", leadIds: (a) => [a.lead_id] },
  draft_outreach_message: { kind: "scoped", leadIds: (a) => [a.leadId] },
  create_lead: { kind: "new_lead", why: "the row it returns is the one it just made" },

  // ── Overviews that count or name leads ───────────────────────────────────
  get_system_context: { kind: "scoped", narrowsRead: true },
  get_dashboard_stats: { kind: "scoped", narrowsRead: true },
  get_team_activity: { kind: "scoped", narrowsRead: true },
  get_inbox_replies: { kind: "scoped", narrowsRead: true },

  // ── Leads reached through another record ─────────────────────────────────
  get_notes: { kind: "scoped", narrowsRead: true },
  get_wholesale_buyers: { kind: "scoped", narrowsRead: true },
  get_wholesale_buyer_matches: { kind: "scoped", narrowsRead: true },
  get_wholesale_blasts: { kind: "scoped", narrowsRead: true },
  record_buyer_blast_response: { kind: "scoped", narrowsRead: true },
  create_task: { kind: "scoped", leadIds: (a) => taskLead(a.entityType, a.entityId) },
  schedule_followup: { kind: "scoped", leadIds: (a) => taskLead(a.entity_type, a.entity_id) },
  schedule_follow_up: { kind: "scoped", leadIds: (a) => taskLead(a.entityType, a.entityId) },
  browse_search: {
    kind: "scoped",
    leadIds: (a) => {
      const to = a.attach_to as { kind?: unknown; id?: unknown } | null | undefined;
      return taskLead(to?.kind, to?.id);
    },
  },

  // ── Sends ────────────────────────────────────────────────────────────────
  send_email: { kind: "scoped", leadIds: (a) => [a.lead_id || null], sendsTo: (a) => (a.lead_id ? {} : { email: a.email }) },
  send_sms: { kind: "scoped", leadIds: (a) => [a.lead_id || null], sendsTo: (a) => (a.lead_id ? {} : { phone: a.phone_number }) },
  send_gmail: { kind: "scoped", sendsTo: (a) => ({ email: a.to }) },

  // ── Properties, parcels, research ────────────────────────────────────────
  get_properties: none(PROPERTY_ROW),
  get_property_details: none(PROPERTY_ROW),
  create_property: none(PROPERTY_ROW),
  update_property: none(PROPERTY_ROW),
  create_properties_batch: none(PROPERTY_ROW),
  get_property_enrichment: none(PROPERTY_ROW),
  research_property: none(PARCEL_RESEARCH),
  extract_properties_from_text: none("reads the text the person pasted"),
  run_comps: none(PARCEL_RESEARCH),
  run_comps_analysis: none(PARCEL_RESEARCH),
  browse_web: none(PARCEL_RESEARCH),
  search_mls_listings: none(PARCEL_RESEARCH),
  get_mls_comps: none(PARCEL_RESEARCH),
  retrieve_land_knowledge: none(PARCEL_RESEARCH),
  get_parcel_passport: none(PROPERTY_ROW),
  get_permit_gates: none(NO_LEAD_FIELD),
  get_land_listings: none(NO_LEAD_FIELD),
  get_land_listing: none(NO_LEAD_FIELD),
  get_listing_paste_text: none(NO_LEAD_FIELD),
  mark_land_listing_listed: none(NO_LEAD_FIELD),
  batch_leads_skip_trace: none("refused for everyone before it runs (the FCRA gate in executeTool)"),

  // ── Deals and offers ─────────────────────────────────────────────────────
  get_deals: none(DEAL_ROW),
  create_deal: none(DEAL_ROW),
  update_deal: none(DEAL_ROW),
  draft_offer: none("written from the deal and property rows; it names no seller"),
  generate_offer: none(PROPERTY_ROW),
  generate_offer_letter: none("written from the names the person gave in the request"),
  get_wholesale_buy_box: none(NO_LEAD_FIELD),
  get_wholesale_triage: none(PROPERTY_ROW),
  get_wholesale_assignments: none("contract assignments on a deal; the end buyer is the name written on the contract"),
  get_wholesale_decision: none(NO_LEAD_FIELD),
  get_wholesale_disposition_packet: none("the packet a buyer is shown about the property; it names no lead"),
  get_subdivision_decision: none(NO_LEAD_FIELD),
  get_lot_pricing: none(NO_LEAD_FIELD),
  get_agent_own_book_decision: none(NO_LEAD_FIELD),
  get_dual_agency_record: none(DEAL_ROW),

  // ── Tasks and the person's own memory ────────────────────────────────────
  get_tasks: none("the team's task list, the same one the Today door serves; the lead a task is about is not returned"),
  update_task: none("changes a task, not the lead it is about"),
  complete_task: none("changes a task, not the lead it is about"),
  remember_fact: none("the person's own memory"),
  recall_facts: none("the person's own memory"),
  spawn_subagent: none("the helper acts for the same person, so each tool it runs is held to this table"),

  // ── Finance ──────────────────────────────────────────────────────────────
  get_cashflow_summary: none(NO_LEAD_FIELD),
  get_finance_summary: none(NO_LEAD_FIELD),
  calculate_amortization: none(ARITHMETIC),
  calculate_payment_schedule: none(ARITHMETIC),
  calculate_roi: none(ARITHMETIC),
  structure_creative_finance_terms: none(ARITHMETIC),
  get_creative_finance_decision: none(NO_LEAD_FIELD),
  record_creative_finance_decision_change: none(NO_LEAD_FIELD),
  get_note_origination_records: none(NO_LEAD_FIELD),
  get_note_acquisitions: none("bought notes; the payer is the name written on the note"),
  get_note_acquisition: none("a bought note; the payer is the name written on the note"),
  get_note_delinquency_ladder: none(NO_LEAD_FIELD),
  get_note_workout_analysis: none(NO_LEAD_FIELD),
  move_note_acquisition_stage: none("a bought note; the payer is the name written on the note"),
  set_note_servicing_arrangement: none(NO_LEAD_FIELD),
  get_land_payoff_quote: none(NO_LEAD_FIELD),
  get_tax_certificates: none(NO_LEAD_FIELD),
  get_tax_certificate: none(NO_LEAD_FIELD),
  get_tax_certificate_clock: none(NO_LEAD_FIELD),
  get_tax_certificate_ledger: none(NO_LEAD_FIELD),
  record_tax_ledger_entry: none(NO_LEAD_FIELD),
  get_commission_summary: none(NO_LEAD_FIELD),
  get_rent_roll: none("rentals: tenants, not leads"),
  get_rental_leases: none("rentals: tenants, not leads"),
  get_tenants: none("rentals: tenants, not leads"),
  get_lease_ledger: none("rentals: tenants, not leads"),
  get_rental_underwriting_decision: none(NO_LEAD_FIELD),
  get_property_performance: none(NO_LEAD_FIELD),
  record_rent_payment: none("rentals: tenants, not leads"),
  generate_scheduled_rent_charges: none("rentals: tenants, not leads"),
  get_rehab_projects: none(NO_LEAD_FIELD),
  get_rehab_detail: none(NO_LEAD_FIELD),
  get_flip_analysis: none(NO_LEAD_FIELD),
  append_holding_cost_entry: none(NO_LEAD_FIELD),
  record_exit_facts: none(NO_LEAD_FIELD),
  get_lease_abstract: none("rentals: tenants, not leads"),
  get_lease_rent_steps: none(NO_LEAD_FIELD),
  get_lease_cam_status: none(NO_LEAD_FIELD),
  record_tenant_sales_report: none("rentals: tenants, not leads"),
  get_str_stays: none("short stays: guests, not leads"),
  get_str_performance: none(NO_LEAD_FIELD),
  get_str_underwriting_decision: none(NO_LEAD_FIELD),

  // ── Account facts ────────────────────────────────────────────────────────
  get_credits: none(NO_LEAD_FIELD),
  quote_outbound_cost: none(NO_LEAD_FIELD),
  get_campaigns: none("campaign names and totals sent; no recipient"),
  get_sending_identity_status: none(NO_LEAD_FIELD),
  get_plan_limits: none("how much of the plan the organization has used, the figures Settings shows"),
  get_product_facts: none(NO_LEAD_FIELD),
  escalate_to_support: none("files a ticket in the person's own words"),

  // ── The account's own connected services ─────────────────────────────────
  search_gmail: none(OUTSIDE_SYSTEM),
  search_drive: none(OUTSIDE_SYSTEM),
  get_drive_file: none(OUTSIDE_SYSTEM),
  list_calendar_events: none(OUTSIDE_SYSTEM),
  create_calendar_event: none(OUTSIDE_SYSTEM),
  send_slack_message: none(OUTSIDE_SYSTEM),
  get_stripe_customer: none(OUTSIDE_SYSTEM),
  list_stripe_payments: none(OUTSIDE_SYSTEM),
  create_stripe_payment_link: none(OUTSIDE_SYSTEM),
  trigger_zapier: none(OUTSIDE_SYSTEM),
  trigger_make: none(OUTSIDE_SYSTEM),
};

/** True when the call may reach a lead, so the caller's scope has to be known. An unlisted tool counts. */
export function paxToolReachesLeads(toolName: string): boolean {
  const rule = Object.prototype.hasOwnProperty.call(PAX_LEAD_RULES, toolName) ? PAX_LEAD_RULES[toolName] : undefined;
  return rule === undefined || rule.kind === "scoped";
}

/** The answer for a lead number this account does not hold, or this person may not see. */
const noSuchLeadRefusal = () =>
  toolRefusal({
    what: "No lead with that number is in this account",
    why: "It may have been deleted, merged, or the number came from another list",
    unlock: "Search your leads by name or address to find the one you mean",
  });

/** A lead id as every parser would read it; anything else is not one. */
function canonicalId(v: unknown): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? v : null;
  return typeof v === "string" && /^[1-9]\d{0,14}$/.test(v) ? Number(v) : null;
}

/** The addresses in a "to" field. A split, not a pattern around "@": that one is quadratic on a long run with no "@". */
const addressesIn = (text: string): string[] => text.split(/[\s<>,;:"']/).filter((part) => part.includes("@"));

/** True when an address belongs to leads, none of which this person may see. */
async function belongsOnlyToOthers(
  organizationId: number,
  scope: AssignedLeadScope,
  to: { email?: unknown; phone?: unknown },
): Promise<boolean> {
  const mineOrNobodys = (assignees: Array<number | null>) =>
    assignees.length === 0 || assignees.some((a) => a === scope.assignedTo);
  if (typeof to.phone === "string" && to.phone) {
    const at = await storage.findLeadsByPhoneLast10(organizationId, to.phone);
    if (!mineOrNobodys(at.map((l) => l.assignedTo ?? null))) return true;
  }
  if (typeof to.email === "string" && to.email) {
    const addresses = [...new Set(addressesIn(to.email).map((e) => e.toLowerCase()))];
    if (addresses.length === 0) return false;
    const rows = await db
      .select({ email: sql<string>`lower(trim(${leads.email}))`, assignedTo: leads.assignedTo })
      .from(leads)
      .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt), inArray(sql`lower(trim(${leads.email}))`, addresses)));
    if (addresses.some((e) => !mineOrNobodys(rows.filter((r) => r.email === e).map((r) => r.assignedTo)))) return true;
  }
  return false;
}

/**
 * The refusal for a call that names, or would write to, a lead outside the
 * person's scope; null when it may go on. Call it only for a restricted person.
 */
export async function refuseLeadOutsideScope(
  toolName: string,
  args: ToolArgs,
  organizationId: number,
  scope: AssignedLeadScope,
): Promise<{ success: false; error: string; refusal: RefusalParts } | null> {
  const rule = Object.prototype.hasOwnProperty.call(PAX_LEAD_RULES, toolName) ? PAX_LEAD_RULES[toolName] : undefined;
  if (!rule) {
    return toolRefusal({
      what: "I did not do that",
      why: "Your access covers only the leads assigned to you, and I cannot tell which leads this action would reach",
      unlock: "Ask an owner or admin to do it, or do it from the lead's own page",
    });
  }
  if (rule.kind !== "scoped") return null;

  const named = (rule.leadIds?.(args) ?? []).filter((v) => v !== undefined && v !== null);
  if (named.length > 0) {
    const ids = named.map(canonicalId);
    if (ids.some((id) => id === null)) return noSuchLeadRefusal();
    const allowed = await leadIdsInScope(organizationId, scope, ids as number[]);
    if (ids.some((id) => !allowed.has(id as number))) return noSuchLeadRefusal();
  }
  const to = rule.sendsTo?.(args);
  if (to && (await belongsOnlyToOthers(organizationId, scope, to))) {
    return toolRefusal({
      what: "The message was not sent",
      why: "That address is not on a lead assigned to you",
      unlock: "Tell me which of your leads to contact, or ask an owner or admin to assign this one to you",
    });
  }
  return null;
}
