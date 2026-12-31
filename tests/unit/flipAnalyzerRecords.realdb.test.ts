/**
 * What the flip analyzer writes and reads, over a real database.
 *
 *   - a saved draft offer is a draft on the Offers page when the property has a
 *     seller, and says there is no letter yet when it has none. Nothing is
 *     queued, and an offer above the MAO still writes nothing;
 *   - a rule sent as null goes back to the default, and a blank is never 0;
 *   - the rehab project's own monthly holding cost is the one used, on the
 *     screen, in the saved offer's reasoning and in the recorded decision;
 *   - the rental return is on price, rehab with contingency and closing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("flipAnalyzerRecords.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

const tag = `far-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let org = 0;
let otherOrg = 0;
let seller = 0;
let removedSeller = 0;
let withSeller = 0;
let withoutSeller = 0;
let withRemovedSeller = 0;
/** Has a rehab project with its own $1,800 a month; the org's rule says $1,000. */
let withProject = 0;

type FlipRules = Record<string, number>;

async function app(flip: FlipRules | null = null) {
  const { registerFlipAnalyzerRoutes } = await import("../../server/routes-flip-analyzer");
  const { default: flipDecision } = await import("../../server/routes-flip-decision");
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      organization: { id: org, underwritingDefaults: flip ? { flip } : null },
      organizationId: org,
      user: { id: USER_ID },
    });
    next();
  });
  a.use("/api/fix-and-flip", flipDecision);
  registerFlipAnalyzerRoutes(a);
  return a;
}

const offerFor = (propertyId: number, offerCents = 14_000_000) => ({
  propertyId,
  arvCents: 28_500_000,
  rehabEstimateCents: 4_500_000,
  offerCents,
  reviewDueAt: null,
});

async function written() {
  const { db } = await import("../../server/db");
  const { offers, offerLetters } = await import("@shared/schema");
  return {
    offers: await db.select().from(offers).where(eq(offers.organizationId, org)),
    letters: await db.select().from(offerLetters).where(eq(offerLetters.organizationId, org)),
  };
}

describe.runIf(realDbAvailable)("flip analyzer records, over a real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, leads, properties } = await import("@shared/schema");
    const { rehabs, rehabLineItems } = await import("@shared/schema/fix-and-flip");
    const newOrg = async (which: string) =>
      (await db.insert(organizations).values({ name: `${tag}-${which}`, slug: `${tag}-${which}`, ownerId: `${tag}-${which}` } as never).returning())[0].id;
    org = await newOrg("a");
    otherOrg = await newOrg("b");
    const lead = async (deletedAt: Date | null) =>
      (await db.insert(leads).values({ organizationId: org, firstName: "Sam", lastName: "Seller", deletedAt } as never).returning())[0].id;
    seller = await lead(null);
    removedSeller = await lead(new Date("2026-01-01T00:00:00Z"));
    const property = async (n: string, sellerId: number | null) =>
      (await db.insert(properties).values({ organizationId: org, apn: `${tag}-${n}`, county: "Fulton", state: "GA", sizeAcres: "0.2", status: "prospect", sellerId } as never).returning())[0].id;
    withSeller = await property("s", seller);
    withoutSeller = await property("n", null);
    withRemovedSeller = await property("r", removedSeller);
    withProject = await property("p", null);
    const [project] = await db.insert(rehabs).values([
      { organizationId: org, propertyId: withProject, name: "Project", holdingCostMonthlyCents: 180_000 },
      // Another account's project on the same property id must never be read.
      { organizationId: otherOrg, propertyId: withoutSeller, name: "Not ours", holdingCostMonthlyCents: 999_900 },
    ] as never).returning();
    await db.insert(rehabLineItems).values({ organizationId: org, rehabId: project.id, category: "kitchen", scope: "Kitchen", budgetCents: 4_500_000 } as never);
  });

  beforeEach(async () => {
    const { db } = await import("../../server/db");
    const { offers, offerLetters } = await import("@shared/schema");
    await db.delete(offerLetters).where(eq(offerLetters.organizationId, org));
    await db.delete(offers).where(eq(offers.organizationId, org));
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    await deleteOrgRows(db, [org, otherOrg]);
    await db.delete(organizations).where(inArray(organizations.id, [org, otherOrg]));
    await pool.end();
  });

  it("a property with a seller gets one draft letter, with no text, not queued", async () => {
    const res = await request(await app()).post("/api/flip-analyzer/offer").send(offerFor(withSeller));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = await written();
    expect(rows.offers).toHaveLength(1);
    expect(rows.letters).toHaveLength(1);
    expect(rows.letters[0]).toMatchObject({
      id: res.body.letterId,
      leadId: seller,
      propertyId: withSeller,
      offerAmount: "140000.00",
      status: "draft",
      letterContent: null,
      // Nobody chose an expiry, an assessed value or a share of one.
      expirationDays: null,
      assessedValue: null,
      offerPercent: null,
    });
    expect(res.body.note).toContain("under Offers");
    expect(res.body.note).toContain("Nothing was sent");

    // And it cannot be mailed as it stands.
    const { offerLetterQueueRefusal } = await import("@shared/outreach/offerLetterQueue");
    expect(offerLetterQueueRefusal(rows.letters[0])).toBeTruthy();
  });

  it.each([
    ["no seller", () => withoutSeller],
    ["a seller who was removed", () => withRemovedSeller],
  ])("a property with %s keeps the offer and says there is no letter", async (_name, id) => {
    const res = await request(await app()).post("/api/flip-analyzer/offer").send(offerFor(id()));
    expect(res.status).toBe(200);
    expect(res.body.letterId).toBeNull();
    expect(res.body.note).toContain("Recorded on this property");
    const rows = await written();
    expect(rows.offers).toHaveLength(1);
    expect(rows.letters).toHaveLength(0);
  });

  it("an offer above the MAO is refused and writes neither row", async () => {
    // $285,000 × 70% − $45,000 × 1.1 = $150,000.
    const res = await request(await app()).post("/api/flip-analyzer/offer").send(offerFor(withSeller, 15_000_001));
    expect(res.status).toBe(400);
    const rows = await written();
    expect(rows.offers).toHaveLength(0);
    expect(rows.letters).toHaveLength(0);
  });

  it("null goes back to the default, and only what was sent is stored", async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const res = await request(await app({ sellingCostPct: 9, holdMonths: 4 }))
      .patch("/api/flip-analyzer/defaults")
      .send({ sellingCostPct: null, maoRulePct: 65 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.values).toMatchObject({ sellingCostPct: 7, maoRulePct: 65, holdMonths: 4 });
    expect(res.body.sources).toMatchObject({
      sellingCostPct: "platform_default",
      rehabContingencyPct: "platform_default",
      maoRulePct: "org_rule",
      holdMonths: "org_rule",
    });
    const [row] = await db.select().from(organizations).where(eq(organizations.id, org));
    expect(row.underwritingDefaults?.flip).toEqual({ holdMonths: 4, maoRulePct: 65 });
  });

  it.each([{ sellingCostPct: "" }, { maoRulePct: "70" }, { holdMonths: 2.5 }, { maoRulePct: 0 }, { monthlyHoldingCostCents: 10_000_001 }])(
    "a rule that is not a number in range is refused: %j",
    async (patch) => {
      const res = await request(await app()).patch("/api/flip-analyzer/defaults").send(patch);
      expect(res.status).toBe(422);
    },
  );

  it("every rule field's range on the form is the range the server takes", async () => {
    const { RULE_FIELDS } = await import("../../client/src/lib/flip-rules");
    const a = await app();
    const status = async (key: string, value: number) =>
      (await request(a).patch("/api/flip-analyzer/defaults").send({ [key]: value })).status;
    for (const f of RULE_FIELDS) {
      const wire = (n: number) => (f.kind === "money" ? n * 100 : n);
      expect([f.key, await status(f.key, wire(f.min)), await status(f.key, wire(f.max))]).toEqual([f.key, 200, 200]);
      expect([f.key, await status(f.key, wire(f.min) - 1), await status(f.key, wire(f.max) + 1)]).toEqual([f.key, 422, 422]);
    }
  });

  it("the project's own holding cost is used and named; another account's is not", async () => {
    const a = await app({ monthlyHoldingCostCents: 100_000 });
    const mao = async (propertyId: number) => {
      const res = await request(a).post("/api/flip-analyzer/mao").send({ propertyId, arvCents: 28_500_000, rehabEstimateCents: 4_500_000 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const line = (res.body.assumptions as Array<{ key: string; source: string }>).find((x) => x.key === "holdingCost");
      return { cents: res.body.holdingCostCents, source: line?.source };
    };
    // Six months is the default hold.
    expect(await mao(withProject)).toEqual({ cents: 1_080_000, source: "rehab_project" });
    expect(await mao(withoutSeller)).toEqual({ cents: 600_000, source: "org_rule" });
  });

  it("the saved offer and the recorded decision rest on the same project figure", async () => {
    const { db } = await import("../../server/db");
    const { scenarios } = await import("@shared/schema");
    const a = await app({ monthlyHoldingCostCents: 100_000 });
    const recorded = async () => {
      const all = await db.select().from(scenarios).where(eq(scenarios.organizationId, org));
      const last = all.sort((x, y) => x.id - y.id).at(-1);
      const list = (last?.assumptions ?? []) as Array<{ key: string; value: unknown; origin: string; basis?: string }>;
      return list.find((x) => x.key === "holdingCost");
    };
    await request(a).post("/api/flip-analyzer/offer").send(offerFor(withProject)).expect(200);
    expect(await recorded()).toMatchObject({ origin: "user", basis: expect.stringContaining("rehab project") });

    const decided = await request(a).post("/api/fix-and-flip/decide").send({
      propertyId: withProject,
      arv: { source: "operator_stated", arvCents: 28_500_000 },
      purchasePriceCents: 14_000_000,
      kind: "acquire",
      choice: "Acquire at $140,000",
      rationale: "Clears our floor.",
      reviewDueAt: null,
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(await recorded()).toMatchObject({ origin: "user", basis: expect.stringContaining("rehab project") });
  });

  it("the rental return counts rehab with contingency and closing, and says when rehab is missing", async () => {
    const a = await app();
    const body = { purchasePriceCents: 15_000_000, monthlyRentCents: 185_000 };
    // Rent $22,200 less 40% = $13,320. Cost $150,000 + $49,500 + $3,000 = $202,500.
    const full = (await request(a).post("/api/flip-analyzer/rental").send({ ...body, rehabEstimateCents: 4_500_000 })).body;
    expect(full).toMatchObject({ annualNoiCents: 1_332_000, totalCostCents: 20_250_000, returnOnTotalCostPct: 6.6 });
    const noRehab = (await request(a).post("/api/flip-analyzer/rental").send({ ...body, rehabEstimateCents: null })).body;
    expect(noRehab).toMatchObject({ totalCostCents: 15_300_000, rehabWithContingencyCents: null, returnOnTotalCostPct: 8.7 });
    expect(noRehab.missing.join(" ")).toContain("leaves out what the repairs would cost");
  });
});
