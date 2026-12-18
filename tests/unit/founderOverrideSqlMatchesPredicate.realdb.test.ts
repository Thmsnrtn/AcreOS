/**
 * The SQL twin `founderOverrideRecorded` (server/services/decisions/
 * founderOverrideSql.ts) and `isFounderOverride` (shared/decisions/
 * founderOverride.ts) give the same verdict on every value, evaluated by a
 * REAL Postgres, not by reading the SQL text.
 *
 * Values cover each machine stamp as its writer forms it, founder values, a
 * value that only CONTAINS a stamp, null, and the empty string. No table is
 * touched: the predicate is evaluated over a VALUES list.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("founderOverrideSqlMatchesPredicate");

const describeReal = realDbAvailable ? describe : describe.skip;

const VALUES: (string | null)[] = [
  "[AUTO] Low risk, matches the playbook",
  "[AUTO] ",
  "[AUTO-REJECT] Duplicate of #42",
  "[DEFAULT after 3d] Approve the refund",
  "reverse",
  "reject",
  "option:a — Approve",
  "option:decline — Not now",
  "Founder note: see [AUTO] above", // contains a stamp, does not start with one
  "[AUTOMATED report] founder typed this", // a bracket, but not a stamp prefix
  "",
  null,
];

describeReal("founderOverrideRecorded matches isFounderOverride (real DB)", () => {
  let db: any;
  let drizzle: typeof import("drizzle-orm");
  let recorded: typeof import("../../server/services/decisions/founderOverrideSql").founderOverrideRecorded;
  let isFounderOverride: typeof import("../../shared/decisions/founderOverride").isFounderOverride;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    ({ founderOverrideRecorded: recorded } = await import("../../server/services/decisions/founderOverrideSql"));
    ({ isFounderOverride } = await import("../../shared/decisions/founderOverride"));
  });

  it("gives the same verdict for every value", async () => {
    const { sql } = drizzle;
    const rows = VALUES.map((v, i) => sql`(${i}::int, ${v}::text)`);
    const res = await db.execute(
      sql`SELECT i, coalesce(${recorded(sql`v`)}, false) AS rec FROM (VALUES ${sql.join(rows, sql`, `)}) AS t(i, v) ORDER BY i`,
    );
    const got = (res.rows as { i: number; rec: boolean }[]).map((r) => r.rec);
    expect(got).toHaveLength(VALUES.length);
    expect(got).toEqual(VALUES.map((v) => isFounderOverride(v)));
    // Non-vacuity: both verdicts occur.
    expect(got).toContain(true);
    expect(got).toContain(false);
  });
});
