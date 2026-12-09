-- 0326 — County Supply Board onboarding workflow state.
--
-- The board (founder-only) ranks the dossiered counties by usability and
-- stages their onboarding. This table is the workflow layer only: one row
-- per staged county, its stage, the FD5 decision-card pointer when a
-- signature/spend ruling was required, and the audit copy of the licence
-- terms recorded at go-live. The terms themselves are enforced from
-- county_gis_endpoints (migration 0120's licence columns), which the
-- recording writes to — this table never gates a user read.
-- Additive only; mirrors scripts/migrate.mjs (0326 block).

CREATE TABLE IF NOT EXISTS "county_supply_onboards" (
  "id" serial PRIMARY KEY,
  "state" text NOT NULL,
  "county" text NOT NULL,
  "tier" integer NOT NULL,
  "score" real NOT NULL,
  "stage" text NOT NULL DEFAULT 'staged',
  "decision_item_id" integer,
  "licence_terms" jsonb,
  "endpoints_updated" integer NOT NULL DEFAULT 0,
  "recorded_by" text,
  "recorded_at" timestamp,
  "created_at" timestamp DEFAULT now(),
  "updated_at" timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "county_supply_onboards_state_county_uidx" ON "county_supply_onboards" ("state", "county");
CREATE INDEX IF NOT EXISTS "county_supply_onboards_stage_idx" ON "county_supply_onboards" ("stage");
