-- 0322 — county_markets records where its numbers came from.
--
-- The nightly county market job (server/jobs/countyAssessorIngest.ts) now
-- writes only measured statistics and NULL otherwise. These columns say how
-- each row was measured, so a reader can tell "not enough sales" from "no
-- source" and weigh a median by its sample size. Additive and nullable.
ALTER TABLE "county_markets" ADD COLUMN IF NOT EXISTS "sales_last_90_days" integer;
ALTER TABLE "county_markets" ADD COLUMN IF NOT EXISTS "sample_size" integer;
ALTER TABLE "county_markets" ADD COLUMN IF NOT EXISTS "stats_status" text;
ALTER TABLE "county_markets" ADD COLUMN IF NOT EXISTS "stats_source" text;

-- One row per county. The job's upsert targets (state, county), and no unique
-- index existed, so every write failed on its ON CONFLICT clause (the old job
-- swallowed the error; onConflictTargetsAreFullUniqueConstraints registered
-- it). The rows are derived statistics, recomputed nightly, holding no
-- organization's data; a duplicate keeps its newest row.
-- destructive-reviewed: removes only duplicate derived county statistics (no tenant data), recomputed nightly | rollback: none needed; the next nightly run rewrites every county it selects
DELETE FROM "county_markets" a USING "county_markets" b WHERE a."state" = b."state" AND a."county" = b."county" AND a."id" < b."id";
CREATE UNIQUE INDEX IF NOT EXISTS "county_markets_state_county_uidx" ON "county_markets" ("state", "county");
