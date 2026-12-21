/**
 * The night-cap snapshot invents no monthly expenses.
 *
 * GET /api/night-cap/snapshot computed a "freedom meter" against
 * `monthlyExpenses = 5000`, a constant: no customer ever entered expenses and
 * no column holds them. From it, every org was served:
 *   - monthlyExpenses: 5000;
 *   - freedomPercent: active note income ÷ 5000;
 *   - distanceToFreedom: 5000 − income;
 *   - and, with income between $4,500 and $5,000, the suggestion "Close one
 *     more note — you're $X from your freedom number".
 * The meter now states the real income and active note count and returns
 * null for every figure that needs a denominator, and the suggestion that
 * measured the invented gap is gone.
 *
 * The same route's stage counts ("pipelineHeat") grouped every deal row by
 * status, so a deleted deal got a "deleted" stage and counted in totalDeals.
 * They now read the deals list's rule (ADMINISTRATIVE_DEAL_STATUSES).
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("nightCapExpenses");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("night-cap snapshot invents no expenses (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let dlSchema: typeof import("../../shared/schema/deal-lifecycle");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;

  const snapshot = async (org: number) => {
    const router = (await import("../../server/routes-night-cap")).default;
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Night cap", settings: {} };
      req.organizationId = org;
      req.user = { id: "night-cap-user" };
      next();
    });
    app.use("/api/night-cap", router);
    const res = await request(app).get("/api/night-cap/snapshot");
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    dlSchema = await import("../../shared/schema/deal-lifecycle");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Night cap ${tag} ${suffix}`, slug: `night-cap-${tag}-${suffix}`, ownerId: `night-cap-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");

    // $4,800 a month of active note income: inside the band where the old
    // rule told the customer they were "$200 from your freedom number".
    const note = (org: number, monthlyPayment: string) => ({
      organizationId: org,
      originalPrincipal: "200000",
      currentBalance: "190000",
      interestRate: "9",
      termMonths: 120,
      monthlyPayment,
      startDate: new Date("2026-01-01T00:00:00Z"),
      firstPaymentDate: new Date("2026-02-01T00:00:00Z"),
      status: "active",
      atrExemptionCode: "legacy",
    });
    await db.insert(schema.notes).values([note(bookOrg, "3000"), note(bookOrg, "1800"), note(otherOrg, "999")] as any);

    // One lead scored today, so the suggestion rules get past "score your leads".
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: bookOrg, firstName: "Night", lastName: `Cap ${suffix}` } as any)
      .returning();
    await db.insert(dlSchema.leadScoreHistory).values({ leadId: lead.id, organizationId: bookOrg, score: 120 } as any);

    const [property] = await db
      .insert(schema.properties)
      .values({ organizationId: bookOrg, apn: `NC-${suffix}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned" } as any)
      .returning();
    const deal = (status: string) => ({ organizationId: bookOrg, propertyId: property.id, type: "acquisition", status });
    await db.insert(schema.deals).values([deal("negotiating"), deal("negotiating"), deal("in_escrow"), deal("deleted"), deal("deleted"), deal("deleted")] as any);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, otherOrg].filter(Boolean);
    await db.delete(dlSchema.leadScoreHistory).where(drizzle.inArray(dlSchema.leadScoreHistory.organizationId, orgs));
    await db.delete(schema.deals).where(drizzle.inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(drizzle.inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.leads).where(drizzle.inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.notes).where(drizzle.inArray(schema.notes.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("states the real note income and count, read from this org only", async () => {
    const body = await snapshot(bookOrg);
    expect(body.freedomMeter.monthlyPassiveIncome).toBe(4800);
    expect(body.freedomMeter.activeNotes).toBe(2);
  });

  it("returns null for expenses and every figure that needs them", async () => {
    const body = await snapshot(bookOrg);
    expect(body.freedomMeter.monthlyExpenses).toBeNull();
    expect(body.freedomMeter.freedomPercent).toBeNull();
    expect(body.freedomMeter.distanceToFreedom).toBeNull();
  });

  it("no number in the response is the old constant or derived from it", async () => {
    const body = await snapshot(bookOrg);
    const numbers: number[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "number") numbers.push(v);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(body);
    expect(numbers).not.toContain(5000);
    expect(numbers).not.toContain(96); // 4800 / 5000
    expect(numbers).not.toContain(200); // 5000 − 4800
  });

  it("never tells the customer how far they are from a freedom number", async () => {
    const body = await snapshot(bookOrg);
    expect(JSON.stringify(body.tomorrowOneThing)).not.toMatch(/freedom number/i);
    expect(body.tomorrowOneThing.action).toBe("Plan tomorrow's direct mail campaign");
  });

  it("stage counts leave deleted deals out", async () => {
    const body = await snapshot(bookOrg);
    expect(body.pipelineHeat.byStage).toEqual({ negotiating: 2, in_escrow: 1 });
    expect(body.pipelineHeat.totalDeals).toBe(3);
  });

  it("reads one org", async () => {
    const body = await snapshot(otherOrg);
    expect(body.freedomMeter.monthlyPassiveIncome).toBe(999);
    expect(body.freedomMeter.activeNotes).toBe(1);
    expect(body.pipelineHeat.totalDeals).toBe(0);
  });
});
