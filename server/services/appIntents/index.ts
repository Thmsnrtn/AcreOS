/**
 * Tahoe E8 — App Intent registry: public entry point.
 *
 * Importing this module guarantees the catalog is registered, then re-exports
 * the registry API plus role-scoped helpers the Pax loop uses. This is the
 * single mount point: server/ai/executive.ts (the Pax tool-use loop) imports
 * `getToolsForRoleFromRegistry` from here instead of hand-maintaining a list,
 * so every registered intent is automatically exposed to Pax.
 */
import { registerAllIntents } from "./catalog";
import {
  intentNames,
  getOpenAIToolDefinitions,
  getAnthropicToolDefinitions,
  type AppIntent,
} from "./registry";

// Register the catalog on first import (idempotent).
registerAllIntents();

export {
  getIntent,
  listIntents,
  intentNames,
  intentsByDoor,
  resolveInputSchema,
  registerIntent,
  getAnthropicToolDefinitions,
  getOpenAIToolDefinitions,
  type AppIntent,
  type CustomerDoor,
  type IntentResult,
  type IntentHandler,
} from "./registry";

/**
 * Role → allowed intent names. Mirrors the legacy getToolsForRole role map in
 * server/ai/tools.ts so the migration is parity-preserving. `executive` and
 * `assistant` get the full catalog; other roles get a curated subset.
 */
const CORE = ["get_system_context", "get_dashboard_stats"];
const MEMORY = ["remember_fact", "recall_facts"];

function roleAllowList(role: string): string[] {
  const all = intentNames();
  const map: Record<string, string[]> = {
    executive: all,
    assistant: all,
    acquisitions: [
      ...CORE, ...MEMORY,
      "get_leads", "get_lead_details", "update_lead_status", "create_lead",
      "get_properties", "create_property", "get_deals", "create_deal",
      "get_wholesale_buy_box", "get_wholesale_triage", "get_wholesale_buyers", "get_wholesale_buyer_matches", "get_wholesale_assignments", "get_wholesale_decision", "get_wholesale_disposition_packet", "get_wholesale_blasts", "record_buyer_blast_response",
      "get_tasks", "create_task", "get_pipeline_summary", "generate_offer",
      "generate_offer_letter", "send_email", "send_sms", "run_comps_analysis",
      "schedule_followup", "draft_offer", "schedule_follow_up", "run_comps",
      "get_stale_leads", "draft_outreach_message",
    ],
    underwriting: [
      ...CORE, ...MEMORY,
      "get_properties", "get_property_details", "update_property", "get_notes",
      "get_note_acquisitions", "get_note_acquisition", "get_note_delinquency_ladder",
      "get_note_workout_analysis", "get_note_origination_records", "move_note_acquisition_stage",
      "get_creative_finance_decision", "structure_creative_finance_terms", "record_creative_finance_decision_change",
      "set_note_servicing_arrangement",
      "get_tax_certificates", "get_tax_certificate", "get_tax_certificate_clock",
      "get_tax_certificate_ledger", "record_tax_ledger_entry",
      "get_rent_roll", "get_rental_leases", "get_tenants", "get_lease_ledger",
      "get_rental_underwriting_decision", "get_property_performance", "record_rent_payment", "generate_scheduled_rent_charges",
      "get_parcel_passport", "get_land_listings", "get_land_listing",
      "get_listing_paste_text", "get_land_payoff_quote", "mark_land_listing_listed",
      "get_rehab_projects", "get_rehab_detail", "get_flip_analysis",
      "append_holding_cost_entry", "record_exit_facts",
      "get_lease_abstract", "get_lease_rent_steps", "get_lease_cam_status", "get_str_stays", "get_str_performance", "get_str_underwriting_decision", "get_permit_gates", "get_subdivision_decision", "get_lot_pricing", "record_subdivision_plan_change", "record_tenant_sales_report",
      "calculate_amortization", "get_cashflow_summary", "get_deals",
      "update_deal", "run_comps_analysis", "run_comps", "calculate_roi",
      "calculate_payment_schedule", "research_property", "draft_offer",
    ],
    marketing: [
      ...CORE, ...MEMORY,
      "get_leads", "get_properties", "get_pipeline_summary", "create_task",
      "send_email", "send_sms", "get_stale_leads", "draft_outreach_message",
    ],
    research: [
      ...CORE, ...MEMORY,
      "get_properties", "get_property_details", "get_leads", "create_property",
      "update_property", "run_comps_analysis", "run_comps", "research_property",
      "calculate_roi", "browse_web", "browse_search",
    ],
    documents: [
      ...CORE,
      "get_leads", "get_lead_details", "get_properties", "get_property_details",
      "get_notes",
      "get_note_acquisitions", "get_note_acquisition", "get_note_delinquency_ladder",
      "get_note_workout_analysis", "get_note_origination_records", "move_note_acquisition_stage",
      "get_creative_finance_decision", "structure_creative_finance_terms", "record_creative_finance_decision_change",
      "set_note_servicing_arrangement",
      "get_tax_certificates", "get_tax_certificate", "get_tax_certificate_clock",
      "get_tax_certificate_ledger", "record_tax_ledger_entry",
      "get_rent_roll", "get_rental_leases", "get_tenants", "get_lease_ledger",
      "get_rental_underwriting_decision", "get_property_performance", "record_rent_payment", "generate_scheduled_rent_charges",
      "get_rehab_projects", "get_rehab_detail", "get_flip_analysis",
      "append_holding_cost_entry", "record_exit_facts",
      "get_lease_abstract", "get_lease_rent_steps", "get_lease_cam_status", "get_str_stays", "get_str_performance", "get_str_underwriting_decision", "get_permit_gates", "get_subdivision_decision", "get_lot_pricing", "record_subdivision_plan_change", "record_tenant_sales_report",
      "get_deals", "get_wholesale_buy_box", "get_wholesale_triage", "get_wholesale_buyers", "get_wholesale_buyer_matches", "get_wholesale_assignments", "get_wholesale_decision", "get_wholesale_disposition_packet", "get_wholesale_blasts", "record_buyer_blast_response",
      "get_parcel_passport", "get_land_listings", "get_land_listing",
      "get_listing_paste_text", "get_land_payoff_quote", "mark_land_listing_listed",
      "generate_offer_letter", "draft_offer",
    ],
  };
  return map[role] ?? map.executive;
}

/**
 * OpenAI/OpenRouter tool list for a given agent role, sourced from the App
 * Intent registry. This is the function the Pax loop consumes. Drop-in
 * replacement for the legacy getToolsForRole in server/ai/tools.ts.
 */
export function getToolsForRoleFromRegistry(role: string): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return getOpenAIToolDefinitions(roleAllowList(role));
}

/**
 * Anthropic tool definitions for a given role — for external agents / a
 * future Anthropic-native Pax path. Derived from the same registry.
 */
export function getAnthropicToolsForRoleFromRegistry(role: string): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return getAnthropicToolDefinitions(roleAllowList(role));
}
