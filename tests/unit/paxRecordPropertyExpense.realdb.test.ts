/**
 * Pax records an operating expense (ledger item multifamily(c), the record
 * change), against a REAL database built from this repository.
 *
 * The multifamily loop's measured NOI is built from the property_expenses
 * ledger, and until now only the expenses tab could write to it: Pax could
 * read a property's T-12 (get_property_performance) but not record the spend
 * that feeds it. record_property_expense makes the same write as
 * POST /api/properties/:id/expenses, under the same rules. Every claim is read
 * back from the real table and the real read:
 *
 *   1. through executeTool, the row lands for THIS org with isOperating derived
 *      from the category, a "What Pax did" receipt is written, and the
 *      property's T-12 read back through get_property_performance now carries
 *      exactly that operating expense;
 *   2. a caller cannot steer the operating flag: mortgage_interest is recorded
 *      but stays out of the operating number even when is_operating: true is
 *      passed;
 *   3. tenant isolation: org A cannot record against org B's property, nor
 *      against a unit of org B, and org A naming a unit on another of its own
 *      properties is refused; nothing is written by any refusal;
 *   4. refuse-not-fabricate: a non-category, a fractional or negative amount,
 *      and an impossible day (Feb 30) are each refused and write nothing;
 *   5. the tool is offered to the model and classified as a record write
 *      that leaves its own receipt.
 *
 * Every run uses its own synthetic orgs (tagged, random) — no real customer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxRecordPropertyExpense.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `pre-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let propA = 0;
let propA2 = 0;
let propB = 0;
let unitA2 = "";
let unitB = "";

const monthsAgo = (n: number) => {
  const d = new Date();
  d.setUTCDate(15);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 10);
};

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Middlesex', 'MA', '0.3', 'prospect', ${`${label} Oak St`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function seedUnit(organizationId: number, propertyId: number, label: string): Promise<string> {
  const { db } = await import("../../server/db");
  const { rentalUnits } = await import("@shared/schema");
  const [u] = await db.insert(rentalUnits).values({ organizationId, propertyId, label, marketRentCents: 150_000 } as never).returning();
  return u.id;
}

async function expenseRows(organizationId: number) {
  const { db } = await import("../../server/db");
  const { propertyExpenses } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return db.select().from(propertyExpenses).where(eq(propertyExpenses.organizationId, organizationId));
}

async function paxReceipts(organizationId: number) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT metadata FROM activity_log
    WHERE organization_id = ${organizationId} AND agent_type = 'pax'`);
  return (r as unknown as { rows: Array<{ metadata: Record<string, unknown> }> }).rows;
}

const run = async (organizationId: number, args: Record<string, unknown>) => {
  const { executeTool } = await import("../../server/ai/tools");
  // The caller is the org's owner, who holds financial_write — the scope the
  // tool's intent declares, so the permission gate is exercised, not skipped.
  const ownerId = organizationId === orgA ? `${tag}-oa` : `${tag}-ob`;
  return executeTool("record_property_expense", args, { id: organizationId, ownerId, isFounder: false } as never, {
    userId: ownerId,
    origin: "chat",
  } as never);
};

describe.runIf(realDbAvailable)("Pax records an operating expense — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-oa` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-ob` } as never).returning();
    orgA = a.id;
    orgB = b.id;
    propA = await seedProperty(orgA, "a1");
    propA2 = await seedProperty(orgA, "a2");
    propB = await seedProperty(orgB, "b1");
    unitA2 = await seedUnit(orgA, propA2, "2A");
    unitB = await seedUnit(orgB, propB, "9B");
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) {
      // The receipts this test caused hold an FK to the org without a cascade.
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id IN (${orgA}, ${orgB})`);
      await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    }
    await pool.end();
  });

  it("1. records the expense for this org, leaves a receipt, and the T-12 read carries it", async () => {
    const r = await run(orgA, {
      property_id: propA,
      category: "insurance",
      amount_cents: 84_000,
      incurred_on: monthsAgo(1),
      vendor: "Harbor Mutual",
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect((r.data as any)?.pendingApproval).toBeUndefined();

    const rows = await expenseRows(orgA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      propertyId: propA,
      category: "insurance",
      amountCents: 84_000,
      incurredOn: monthsAgo(1),
      isOperating: true,
      source: "manual",
      vendor: "Harbor Mutual",
      unitId: null,
    });

    const receipts = (await paxReceipts(orgA)).filter((x) => x.metadata?.tool === "record_property_expense");
    expect(receipts).toHaveLength(1);

    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const perf = await paxGetPropertyPerformance(orgA, { property_id: propA });
    expect(perf.ok, JSON.stringify(perf)).toBe(true);
    const json = JSON.stringify(perf.ok ? perf.data : {});
    expect(json).toContain("84000");
  });

  it("2. the operating flag is the category's: mortgage interest is recorded but never operating", async () => {
    const r = await run(orgA, {
      property_id: propA,
      category: "mortgage_interest",
      amount_cents: 300_000,
      incurred_on: monthsAgo(1),
      is_operating: true,
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const row = (await expenseRows(orgA)).find((x) => x.category === "mortgage_interest");
    expect(row?.isOperating).toBe(false);
    expect((r.data as any).isOperating).toBe(false);
    // And the operating number NOI reads is unchanged by it.
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const perf = await paxGetPropertyPerformance(orgA, { property_id: propA });
    const json = JSON.stringify(perf.ok ? perf.data : {});
    expect(json).toContain("84000");
    expect(json).not.toContain("384000");
  });

  it("3. tenant isolation and unit placement: every cross write is refused and writes nothing", async () => {
    const before = (await expenseRows(orgA)).length;
    const beforeB = (await expenseRows(orgB)).length;
    const cross = await run(orgA, { property_id: propB, category: "repairs", amount_cents: 1_000, incurred_on: monthsAgo(1) });
    expect(cross.success).toBe(false);
    expect(cross.requiredScope, "refused by the tool, not the permission gate").toBeUndefined();
    const crossUnit = await run(orgA, { property_id: propA, unit_id: unitB, category: "repairs", amount_cents: 1_000, incurred_on: monthsAgo(1) });
    expect(crossUnit.success).toBe(false);
    const wrongBuilding = await run(orgA, { property_id: propA, unit_id: unitA2, category: "repairs", amount_cents: 1_000, incurred_on: monthsAgo(1) });
    expect(wrongBuilding.success).toBe(false);
    expect((await expenseRows(orgA)).length).toBe(before);
    expect((await expenseRows(orgB)).length).toBe(beforeB);

    // The right unit on the right building is accepted.
    const ok = await run(orgA, { property_id: propA2, unit_id: unitA2, category: "repairs", amount_cents: 1_000, incurred_on: monthsAgo(1) });
    expect(ok.success, JSON.stringify(ok)).toBe(true);
    expect((await expenseRows(orgA)).find((x) => x.unitId === unitA2)?.propertyId).toBe(propA2);
  });

  it("4. refuse, don't fabricate: bad category, amount or day writes nothing", async () => {
    const before = (await expenseRows(orgA)).length;
    for (const bad of [
      { category: "landscaping_magic", amount_cents: 1_000, incurred_on: monthsAgo(1) },
      { category: "repairs", amount_cents: 10.5, incurred_on: monthsAgo(1) },
      { category: "repairs", amount_cents: -1, incurred_on: monthsAgo(1) },
      { category: "repairs", amount_cents: 1_000, incurred_on: "2026-02-30" },
      { category: "repairs", amount_cents: 1_000 },
    ]) {
      const r = await run(orgA, { property_id: propA, ...bad });
      expect(r.success, JSON.stringify(bad)).toBe(false);
      expect(r.requiredScope, "refused by the tool, not the permission gate").toBeUndefined();
      expect(r.refusal?.what, JSON.stringify(r)).toBe("Nothing was recorded on the expense ledger");
    }
    expect((await expenseRows(orgA)).length).toBe(before);
  });

  it("5. the tool is offered to the model and classified as a record write with its own receipt", async () => {
    const { toolDefinitions } = await import("../../server/ai/tools");
    const def = (toolDefinitions as Record<string, any>).record_property_expense;
    expect(def?.parameters.required).toEqual(["property_id", "category", "amount_cents", "incurred_on"]);
    const { PROPERTY_EXPENSE_CATEGORIES } = await import("@shared/rental/propertyExpense");
    expect(def.parameters.properties.category.enum).toEqual([...PROPERTY_EXPENSE_CATEGORIES]);
    const { CAPABILITY_ROWS } = await import("@shared/pax-capabilities");
    expect(CAPABILITY_ROWS.record_property_expense).toMatchObject({ group: "changes_records", receipt: "own", scope: "financial_write" });
  });
});
