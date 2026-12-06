/**
 * Every column shared/schema declares has the type the database holds — and a
 * timestamptz instant reads back as the same instant on a non-UTC session —
 * against a REAL database built from this repository.
 *
 * Data audit D-5 (#1099). The column-mirror gate compares NAMES only, so 101
 * type disagreements were invisible. The consequential class: 22 columns
 * declared `timestamp` that the database holds as `timestamptz`. Drizzle reads
 * a `timestamp` column by appending "+0000" to the driver's string, which
 * already carries an offset; V8 then honours the LAST offset. On a UTC session
 * that is harmless. On any other session timezone the instant shifts by the
 * offset — a 5-minute secret-paste TTL, a TCPA consent time, an autopay
 * freeze. Nothing pins the session timezone (server/db.ts), so correctness
 * rested on the database's default. Four coordinates were declared `real` on
 * `numeric` columns, so the app received strings typed as numbers.
 *
 * POPULATION: every PgTable exported by `@shared/schema` or any module under
 * `shared/schema/` or `shared/models/` (glob, so a table outside the barrel is
 * still read). A column is compared when the database has it; the column
 * mirror owns missing columns. COMPARED_FLOOR keeps the population honest.
 */
import { describe, expect, it } from "vitest";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "@shared/schema";
import { realDbAvailable, realDbUrl, useRealDb } from "../helpers/realDb";

useRealDb("declaredColumnTypesMatch.realdb.test.ts");

const MODULES: Array<Record<string, unknown>> = [
  schema as Record<string, unknown>,
  ...Object.values(import.meta.glob<Record<string, unknown>>("../../shared/schema/*.ts", { eager: true })),
  ...Object.values(import.meta.glob<Record<string, unknown>>("../../shared/models/*.ts", { eager: true })),
];

/** Measured 2026-12-06: 10,120 declared columns, all present on a repo-built database. A floor, not a target. */
const COMPARED_FLOOR = 9500;

/**
 * Declared `varchar`, held as `uuid`. Reads are identical (pg returns uuid as a
 * string) and every writer passes a generated uuid, so no value changes. Kept
 * as an exact register, never a shape rule: a NEW varchar-over-uuid column is
 * a failure here until someone decides it. Shrink-only — aligning one to
 * `uuid()` removes its line, and a line that no longer mismatches fails.
 */
const VARCHAR_DECLARED_UUID_IN_DB: ReadonlySet<string> = new Set([
  "account_ledger_entries.id",
  "activation_events.id",
  "ai_eval_gate_runs.id",
  "ai_models.id",
  "ai_test_cases.id",
  "ai_test_runs.id",
  "ai_test_runs.test_case_id",
  "arv_calculations.id",
  "auction_bid_log.id",
  "audit_events.id",
  "auth_fail_attempts.id",
  "bid_estimates.id",
  "buyer_blast_recipients.id",
  "cc_r_templates.id",
  "churn_reasons.id",
  "cma_reports.id",
  "cohort_assignments.id",
  "community_letters.id",
  "construction_draws.id",
  "contractor_payments.id",
  "contractor_w9_documents.id",
  "contractors.w9_document_id",
  "data_processing_agreements.id",
  "disclosure_timing_scheduled.id",
  "disclosure_timing_scheduled.statutory_form_id",
  "double_close_deals.id",
  "dsar_requests.id",
  "dsar_requests_lifecycle.id",
  "email_events.id",
  "fair_lending_audit_runs.id",
  "fcra_attestations.id",
  "lease_addendums.id",
  "lease_tenants.id",
  "legal_holds.id",
  "lot_basis_allocations.id",
  "lot_pricing_rules.id",
  "maintenance_tickets.id",
  "ml_training_snapshots.id",
  "move_inspections.signing_packet_id",
  "note_assignments.id",
  "note_loss_mit_actions.id",
  "note_ownership_splits.id",
  "note_payments.id",
  "nps_micro_surveys.id",
  "org_vertical_packs.id",
  "permit_gates.id",
  "pre_churn_rungs.id",
  "pricing_experiments.id",
  "properties.subdivision_plan_id",
  "quiet_title_steps.id",
  "reconciliation_rules.id",
  "reconciliation_runs.id",
  "reconciliation_runs.rule_id",
  "rehab_line_items.contractor_id",
  "rent_payments.id",
  "rental_leases.parent_lease_id",
  "retention_events.id",
  "retention_policies.id",
  "revenue_recognition_periods.id",
  "security_deposits.id",
  "statutory_forms.id",
  "subdivision_plans.id",
  "synthetic_check_runs.id",
  "tenant_screenings.id",
  "tenant_screenings.tenant_id",
  "user_sign_in_locations.id",
  "vendor_adoption_metrics.id",
  "vendor_referral_fees.id",
]);

/** Other deliberate differences, each with its reason. */
const DELIBERATE: Record<string, string> = {
  // Left for the founder. The database holds these as bare `numeric`; declaring
  // that truthfully raises the numeric-no-precision ratchet, and giving them
  // precision is the ALTER that ratchet reserves for the founder (it rounds
  // stored values). Reads are strings either way; a non-numeric text write
  // already fails at the database.
  "county_markets.median_price_per_acre": "declared text, held as bare numeric — founder decision (numeric-no-precision ratchet).",
  "county_markets.price_change_percent": "declared text, held as bare numeric — founder decision (numeric-no-precision ratchet).",
  "autopilot_experiences.cost_usd": "declared numeric(10,2), held as bare numeric (sub-cent AI costs) — founder decision (numeric-no-precision ratchet).",
  "solene_embedded_records.embedding":
    "vectorColumn's dimension is runtime-configurable (EMBEDDING_DIM, default 1024), so the declaration carries no fixed vector(n).",
};

/** format_type() and Drizzle's getSQLType() spell the same type differently. */
export function normalizeType(t: string): string {
  return t
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, "($1,$2)")
    .replace(/^serial$/, "integer")
    .replace(/^bigserial$/, "bigint")
    .replace(/^smallserial$/, "smallint")
    .replace(/^timestamp(\(\d\))?$/, "timestamp$1 without time zone")
    .replace(/^time(\(\d\))?$/, "time$1 without time zone")
    .replace(/^varchar/, "character varying")
    .replace(/^decimal/, "numeric")
    .replace(/^char\b/, "character");
}

function declaredColumns(): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Set<unknown>();
  for (const mod of MODULES) {
    for (const v of Object.values(mod)) {
      if (!is(v, PgTable) || seen.has(v)) continue;
      seen.add(v);
      const cfg = getTableConfig(v);
      for (const col of cfg.columns) out.set(`${cfg.name}.${col.name}`, col.getSQLType());
    }
  }
  return out;
}

describe("the type normalizer does not hide a real difference", () => {
  it("keeps timestamptz, precision and array distinctions", () => {
    expect(normalizeType("timestamp")).not.toBe(normalizeType("timestamp with time zone"));
    expect(normalizeType("numeric(10, 2)")).toBe(normalizeType("numeric(10,2)"));
    expect(normalizeType("numeric(10, 2)")).not.toBe(normalizeType("numeric(10,4)"));
    expect(normalizeType("numeric")).not.toBe(normalizeType("numeric(10,2)"));
    expect(normalizeType("real")).not.toBe(normalizeType("numeric"));
    expect(normalizeType("text[]")).not.toBe(normalizeType("text"));
    expect(normalizeType("varchar(255)")).toBe("character varying(255)");
  });
});

describe.runIf(realDbAvailable)("declared column types match the database (data audit D-5)", () => {
  it("every declared column's type is the database's, or is in the register with a reason", async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    try {
      const rows = ((await db.execute(sql`
        SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS ft
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`)) as unknown as {
        rows: Array<{ t: string; c: string; ft: string }>;
      }).rows;
      const inDb = new Map(rows.map((r) => [`${r.t}.${r.c}`, r.ft]));

      const declared = declaredColumns();
      let compared = 0;
      const mismatched = new Map<string, string>();
      for (const [key, sqlType] of declared) {
        const ft = inDb.get(key);
        if (ft === undefined) continue;
        compared++;
        if (normalizeType(sqlType) !== normalizeType(ft)) mismatched.set(key, `declared ${sqlType}, database ${ft}`);
      }
      expect(compared, "declared columns found in the database").toBeGreaterThanOrEqual(COMPARED_FLOOR);

      const unexplained = [...mismatched].filter(([k, why]) => {
        if (DELIBERATE[k]) return false;
        if (VARCHAR_DECLARED_UUID_IN_DB.has(k) && /^declared varchar, database uuid$/.test(why)) return false;
        return true;
      });
      expect(unexplained.map(([k, why]) => `${k}: ${why}`), "declared type differs from the database — align the declaration").toEqual([]);

      const stale = [...VARCHAR_DECLARED_UUID_IN_DB, ...Object.keys(DELIBERATE)].filter((k) => !mismatched.has(k));
      expect(stale, "register entries that no longer mismatch (or no longer exist) — delete them").toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("a timestamptz instant reads back as the same instant on a non-UTC session", async () => {
    const pg = (await import("pg")).default;
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { eq, sql } = await import("drizzle-orm");
    const { organizations } = await import("@shared/schema");
    const pool = new pg.Pool({ connectionString: realDbUrl, options: "-c TimeZone=Asia/Kolkata", max: 1 });
    const kdb = drizzle(pool);
    const tag = `d5tz${Date.now().toString(36)}`;
    const instant = "2026-12-06T04:00:00.000Z";
    let id = 0;
    try {
      const zone = (await kdb.execute(sql`SHOW TimeZone`)) as unknown as { rows: Array<{ TimeZone: string }> };
      expect(zone.rows[0].TimeZone, "the session really is non-UTC").toBe("Asia/Kolkata");
      const ins = (await kdb.execute(
        sql.raw(`INSERT INTO organizations (name, slug, owner_id, autopay_frozen_until) VALUES ('${tag}', '${tag}', '${tag}-o', '${instant}') RETURNING id`),
      )) as unknown as { rows: Array<{ id: number }> };
      id = Number(ins.rows[0].id);
      const [row] = await kdb.select({ until: organizations.autopayFrozenUntil }).from(organizations).where(eq(organizations.id, id));
      expect(row.until?.toISOString()).toBe(instant);
    } finally {
      if (id) await kdb.execute(sql.raw(`DELETE FROM organizations WHERE id = ${id}`)).catch(() => undefined);
      await pool.end();
    }
  });
});
