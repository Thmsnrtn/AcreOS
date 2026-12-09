// ============================================================================
// SHARED/SCHEMA/COUNTY-SUPPLY.TS
// ----------------------------------------------------------------------------
// County Supply Board (founder-only, 2026-12) — onboard workflow state.
//
// One row per county the founder has staged for onboarding from the
// County Supply Board. The scored dossier record lives in
// server/services/countySupply/countySupplyScores.ts (the packs stay the
// legal record); this table is the WORKFLOW state: stage, the FD5
// decision-card pointer when a signature/spend ruling was required, and
// the licence terms recorded at go-live. Recording also writes the terms
// onto county_gis_endpoints (the licence gate's own columns), so the
// limits enforced on users are the gate's, not a parallel copy — this
// row's licence_terms is the audit copy of what was recorded.
//
// Extracted from the shared/schema.ts monolith per DEFECT-0048 (the
// schema-monolith-tables ratchet): new tables land in a domain module
// and are re-exported through the barrel, so no import changes.
// ============================================================================

import {
  pgTable,
  serial,
  text,
  integer,
  real,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// ============================================
// COUNTY SUPPLY ONBOARDS
// ============================================
export const countySupplyOnboards = pgTable("county_supply_onboards", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(), // 2-letter state code
  county: text("county").notNull(), // county name as recorded in the pack
  tier: integer("tier").notNull(), // scoring tier at staging time (1–5)
  score: real("score").notNull(), // usability score at staging time
  // staged → awaiting_founder (FD5 card open) → live; declined is terminal.
  stage: text("stage").notNull().default("staged"),
  decisionItemId: integer("decision_item_id"), // decisions_inbox_items.id when a founder ruling was required
  licenceTerms: jsonb("licence_terms").$type<Record<string, unknown>>(), // recorded at go-live; null before
  endpointsUpdated: integer("endpoints_updated").notNull().default(0), // county_gis_endpoints rows the recording wrote to
  recordedBy: text("recorded_by"),
  recordedAt: timestamp("recorded_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("county_supply_onboards_state_county_uidx").on(table.state, table.county),
  index("county_supply_onboards_stage_idx").on(table.stage),
]);

export type CountySupplyOnboard = typeof countySupplyOnboards.$inferSelect;
