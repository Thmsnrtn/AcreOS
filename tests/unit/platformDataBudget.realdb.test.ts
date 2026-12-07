/**
 * The platform data budget against a REAL database: off by default, a hard
 * monthly cap that concurrent reservations cannot overshoot, refusals before
 * any vendor call, and releases for lookups that billed nothing.
 *
 * The envelope row is keyed by month; this test runs in a synthetic far-future
 * month (the clock is pinned) so it never touches a real month's counter.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("platformDataBudget.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/clock", () => {
  const t = new Date(`2093-0${1 + Math.floor(Math.random() * 9)}-15T12:00:00Z`);
  return { clock: { now: () => new Date(t), nowMs: () => t.getTime() } };
});

describe.runIf(realDbAvailable)("platform data budget — real database", () => {
  const ENV = "PLATFORM_DATA_MONTHLY_BUDGET_CENTS";
  const saved = process.env[ENV];

  async function wipe() {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM agent_budget_envelopes WHERE agent_codename = 'platform_data_purchases' AND month_key LIKE '2093-%'`);
  }

  beforeEach(wipe);
  afterAll(async () => {
    await wipe();
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("is OFF unless the founder sets a cap", async () => {
    const { reservePlatformDataSpend } = await import("../../server/services/providers/platformDataBudget");
    for (const v of [undefined, "", "0", "-5", "abc", "12.5"]) {
      if (v === undefined) delete process.env[ENV];
      else process.env[ENV] = v;
      expect(await reservePlatformDataSpend(20, "test"), String(v)).toMatchObject({ ok: false, reason: "budget_off", budgetCents: 0 });
    }
  });

  it("refuses the reservation that would exceed the cap, and releases give it back", async () => {
    process.env[ENV] = "50";
    const { reservePlatformDataSpend, releasePlatformDataSpend } = await import("../../server/services/providers/platformDataBudget");
    const a = await reservePlatformDataSpend(20, "test");
    const b = await reservePlatformDataSpend(20, "test");
    const c = await reservePlatformDataSpend(20, "test");
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(c).toMatchObject({ ok: false, reason: "budget_exhausted", spentCents: 40, budgetCents: 50 });
    if (!a.ok) throw new Error("unreachable");
    await releasePlatformDataSpend(a);
    expect(await reservePlatformDataSpend(20, "test")).toMatchObject({ ok: true, spentCents: 40 });
  });

  it("concurrent reservations never overshoot the cap", async () => {
    process.env[ENV] = "100";
    const { reservePlatformDataSpend } = await import("../../server/services/providers/platformDataBudget");
    await reservePlatformDataSpend(20, "seed"); // the envelope row exists
    const results = await Promise.all(Array.from({ length: 12 }, () => reservePlatformDataSpend(20, "race")));
    expect(results.filter((r) => r.ok)).toHaveLength(4);
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = (await db.execute(sql`SELECT spent_cents FROM agent_budget_envelopes WHERE agent_codename = 'platform_data_purchases' AND month_key LIKE '2093-%'`)) as unknown as { rows: Array<{ spent_cents: number }> };
    expect(r.rows).toEqual([{ spent_cents: 100 }]);
  });

  it("concurrent FIRST reservations of a month create one envelope, and the cap still holds", async () => {
    process.env[ENV] = "100";
    const { reservePlatformDataSpend } = await import("../../server/services/providers/platformDataBudget");
    // No seed: the envelope does not exist when the racers start.
    const results = await Promise.all(Array.from({ length: 12 }, () => reservePlatformDataSpend(20, "first-race")));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = (await db.execute(sql`SELECT spent_cents FROM agent_budget_envelopes WHERE agent_codename = 'platform_data_purchases' AND month_key LIKE '2093-%'`)) as unknown as { rows: Array<{ spent_cents: number }> };
    expect(r.rows).toEqual([{ spent_cents: 100 }]);
  });

  it("a lowered cap binds at once", async () => {
    process.env[ENV] = "100";
    const { reservePlatformDataSpend } = await import("../../server/services/providers/platformDataBudget");
    expect((await reservePlatformDataSpend(60, "test")).ok).toBe(true);
    process.env[ENV] = "70";
    expect(await reservePlatformDataSpend(20, "test")).toMatchObject({ ok: false, reason: "budget_exhausted" });
  });
});
