/**
 * The Tax optimizer states only the gains the records can back up.
 *
 * It took every closed deal for a sale, so a purchase was shown as sold at the
 * price the customer paid; a blank purchase price was a cost of $0, so the whole
 * sale price was gain and tax; and the holding period ran from the day the deal
 * was typed in. Every case asks the real routes on a real database.
 *
 * SYNTHETIC data only. Skips without ACREOS_REAL_DATABASE_URL.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("taxPageStatesOnlyKnownGains.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
const ACTING = vi.hoisted(() => ({ org: {} as object, prompt: "" }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => {
    const org = ACTING.org as { id: number };
    Object.assign(req, { organization: org, organizationId: org.id, user: { id: "u1" }, permissionContext: { role: "owner" } });
    next();
  },
}));
vi.mock("../../server/services/aiRouter", async (original) => ({
  ...(await original<typeof import("../../server/services/aiRouter")>()),
  generateWithAutoRouting: vi.fn(async (_task: string, _system: string, prompt: string) => {
    ACTING.prompt = prompt;
    return { content: "A summary." };
  }),
}));

const tag = `txg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const at = (day: string) => new Date(`${day}T00:00:00Z`);

describe.runIf(realDbAvailable)("the tax page counts only sales whose gain is known — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  type Org = typeof s.organizations.$inferSelect;
  const orgs: number[] = [];
  let NOW = new Date("2024-09-01T18:00:00Z");

  async function newOrg(over: Partial<typeof s.organizations.$inferInsert> = {}): Promise<Org> {
    const slug = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug, timezone: "America/New_York", ...over }).returning();
    orgs.push(org.id);
    return org;
  }
  async function parcel(org: Org, over: Partial<typeof s.properties.$inferInsert> = {}) {
    const [p] = await db.insert(s.properties).values({
      organizationId: org.id, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10",
      status: "owned", purchasePrice: "40000", purchaseDate: at("2020-05-01"), ...over,
    }).returning();
    return p.id;
  }
  async function deal(org: Org, propertyId: number, over: Partial<typeof s.deals.$inferInsert> = {}) {
    const [d] = await db.insert(s.deals).values({
      organizationId: org.id, propertyId, type: "disposition", status: "closed", acceptedAmount: "100000", closingDate: at("2024-06-15"), ...over,
    }).returning();
    return d.id;
  }
  const assign = (org: Org, dealId: number, status: "draft" | "signed" = "signed") =>
    db.insert(s.contractAssignments).values({ organizationId: org.id, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status });
  const ask = async (org: Org, path: string) => {
    ACTING.org = org;
    return request(app).get(`/api/tax-optimizer/${path}`);
  };
  async function position(org: Org, year = 2024) {
    const res = await ask(org, `position?year=${year}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }
  /** The one sale of an organization, and its totals. */
  async function only(org: Org) {
    const p = await position(org);
    expect(p.transactions).toHaveLength(1);
    return { ...p, sale: p.transactions[0] };
  }

  beforeAll(async () => {
    s = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(NOW));
    app = express();
    app.use(express.json());
    const misc = await import("../../server/routes-misc");
    await misc.registerMiscRoutes(app);
  });
  beforeEach(() => { NOW = new Date("2024-09-01T18:00:00Z"); ACTING.prompt = ""; });
  afterAll(async () => {
    vi.restoreAllMocks();
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  describe("what is a sale", () => {
    it("a closed purchase is not one", async () => {
      const org = await newOrg();
      const id = await deal(org, await parcel(org), { type: "acquisition" });
      expect(await position(org)).toMatchObject({ transactions: [], totalRealizedGains: 0, totalEstimatedTax: 0, salesCounted: 0, salesLeftOut: 0 });
      const res = await ask(org, `deal/${id}`);
      expect(res.status).toBe(400);
      expect(res.body.details.reason).toBe("not_a_sale");
    });

    it("an assigned contract is not one, nor the sale entered beside it; a draft assignment changes nothing", async () => {
      const org = await newOrg();
      const p = await parcel(org, { status: "prospect", purchasePrice: null, purchaseDate: null });
      await assign(org, await deal(org, p, { type: "acquisition", acceptedAmount: "80000" }));
      await deal(org, p, { acceptedAmount: "90000" });
      const drafted = await deal(org, await parcel(org));
      await assign(org, drafted, "draft");
      expect((await position(org)).transactions.map((t: { dealId: number }) => t.dealId)).toEqual([drafted]);
    });

    it("an agent's client deal is not one; their own sale is", async () => {
      const org = await newOrg({ onboardingData: { businessType: "agent_investor" } });
      await deal(org, await parcel(org));
      await deal(org, await parcel(org), { dealBook: "client" });
      const own = await deal(org, await parcel(org), { dealBook: "own_investment" });
      expect((await position(org)).transactions.map((t: { dealId: number }) => t.dealId)).toEqual([own]);
    });

    it("sample, open and deleted deals, and another account's, are left out", async () => {
      const [org, other] = [await newOrg(), await newOrg()];
      await deal(org, await parcel(org, { apn: `SAMPLE-${tag}` }));
      await deal(org, await parcel(org), { status: "in_escrow" });
      await deal(org, await parcel(org), { status: "deleted" });
      await deal(other, await parcel(other));
      expect((await position(org)).transactions).toEqual([]);
    });

    it("the year is the one the sale closed in, December 31 included, on the customer's calendar", async () => {
      const org = await newOrg();
      const last = await deal(org, await parcel(org), { closingDate: new Date("2024-12-31T12:00:00Z") });
      const evening = await deal(org, await parcel(org), { closingDate: new Date("2025-01-01T03:00:00Z") });
      await deal(org, await parcel(org), { closingDate: at("2025-01-01") });
      const undated = await deal(org, await parcel(org), { closingDate: null });
      const p = await position(org);
      expect(p.transactions.map((t: { dealId: number }) => t.dealId).sort()).toEqual([last, evening].sort());
      expect(p.salesWithoutDate).toEqual([undated]);
    });
  });

  describe("what a sale made", () => {
    it("the price less what was paid and the closing costs of both deals", async () => {
      const org = await newOrg();
      const p = await parcel(org);
      await deal(org, p, { type: "acquisition", acceptedAmount: "39000", closingDate: at("2020-05-01"), closingCosts: "1000" });
      await deal(org, p, { closingCosts: "2000", analysisResults: { purchasePrice: 1, improvementCosts: 500 } as never });
      const { sale, ...totals } = await only(org);
      expect(sale).toMatchObject({ acquisitionCost: 40000, realizedGain: 56500, isLongTerm: true, acquisitionDate: "2020-05-01", notKnown: [] });
      expect(totals).toMatchObject({ totalRealizedGains: 56500, longTermGains: 56500, salesCounted: 1, salesLeftOut: 0 });
      expect(totals.totalEstimatedTax).toBeCloseTo(56500 * 0.15, 6);
    });

    it("no purchase price: listed, gain not known, in no total, and the page is told what to enter", async () => {
      const org = await newOrg();
      const blank = await deal(org, await parcel(org, { purchasePrice: null }), { acceptedAmount: "500000" });
      await deal(org, await parcel(org));
      const p = await position(org);
      const row = p.transactions.find((t: { dealId: number }) => t.dealId === blank);
      expect(row).toMatchObject({ saleProceeds: 500000, acquisitionCost: null, realizedGain: null, estimatedTax: null });
      expect(row.notKnown).toEqual(["What this property cost isn't recorded. Enter the purchase price on the property."]);
      expect(p).toMatchObject({ totalRealizedGains: 60000, estimatedNIIT: 0, salesCounted: 1, salesLeftOut: 1 });
      const [candidates, one] = [p.exchange1031Candidates, (await ask(org, `deal/${blank}`)).body];
      expect(candidates.map((c: { dealId: number }) => c.dealId)).not.toContain(blank);
      expect(one).toMatchObject({ gain: null, estimatedFederalTax: null, total: null });
    });

    it("a blank property reads its closed purchase deal, unless that contract was assigned", async () => {
      const org = await newOrg();
      const p = await parcel(org, { purchasePrice: null, purchaseDate: null });
      await deal(org, p, { type: "acquisition", acceptedAmount: "30000", closingDate: at("2023-06-15") });
      await deal(org, p);
      // Bought June 15, 2023 and sold June 15, 2024: one year, not more than one.
      expect((await only(org)).sale).toMatchObject({ acquisitionCost: 30000, realizedGain: 70000, isLongTerm: false, holdingPeriodDays: 366 });
    });

    it("no purchase date: the gain is shown, the term and tax are not, and it is in no total", async () => {
      const org = await newOrg();
      const id = await deal(org, await parcel(org, { purchaseDate: null }));
      const { sale, ...totals } = await only(org);
      expect(sale).toMatchObject({ realizedGain: 60000, isLongTerm: null, holdingPeriodDays: null, estimatedTax: null });
      expect(sale.notKnown).toEqual(["When this property was bought isn't recorded. Enter the purchase date on the property."]);
      expect(totals).toMatchObject({ totalRealizedGains: 0, totalEstimatedTax: 0, salesCounted: 0, salesLeftOut: 1 });
      expect((await ask(org, `deal/${id}`)).body).toMatchObject({ gain: 60000, isLongTerm: null, total: null });
    });

    it("the term runs from purchase to closing, not from when the deal was typed in or to today", async () => {
      const org = await newOrg();
      const id = await deal(org, await parcel(org, { purchaseDate: at("2023-12-01") }), { createdAt: at("2021-01-01") });
      NOW = new Date("2026-12-30T18:00:00Z");
      expect((await only(org)).sale).toMatchObject({ isLongTerm: false, holdingPeriodDays: 197 });
      expect((await ask(org, `deal/${id}`)).body).toMatchObject({ isLongTerm: false, estimatedFederalTax: 60000 * 0.24 });
    });

    it("one recorded price is not the cost of two sales, nor of a parcel split into lots", async () => {
      const org = await newOrg();
      const twice = await parcel(org);
      await deal(org, twice);
      await deal(org, twice, { closingDate: at("2024-07-01") });
      const parent = await parcel(org);
      await parcel(org, { parentParcelId: parent, purchasePrice: null });
      await deal(org, parent);
      const p = await position(org);
      expect(p).toMatchObject({ salesCounted: 0, salesLeftOut: 3 });
      expect(p.transactions.every((t: { realizedGain: number | null }) => t.realizedGain === null)).toBe(true);
    });

    it("a lot with no cost of its own is not known; the parent's price is never used", async () => {
      const org = await newOrg();
      const lot = await parcel(org, { parentParcelId: await parcel(org), purchasePrice: null });
      await deal(org, lot);
      expect((await only(org)).sale).toMatchObject({ acquisitionCost: null, realizedGain: null });
    });

    it("a parcel bought and sold twice: each sale has its own purchase", async () => {
      const org = await newOrg();
      const p = await parcel(org, { purchasePrice: "10000", purchaseDate: at("2022-01-01") });
      await deal(org, p, { type: "acquisition", acceptedAmount: "10000", closingDate: at("2022-01-01") });
      const first = await deal(org, p, { acceptedAmount: "15000", closingDate: at("2024-02-01") });
      await deal(org, p, { type: "acquisition", acceptedAmount: "20000", closingDate: at("2024-04-01") });
      const second = await deal(org, p, { acceptedAmount: "26000", closingDate: at("2024-08-01") });
      const rows = (await position(org)).transactions;
      const of = (id: number) => rows.find((t: { dealId: number }) => t.dealId === id);
      expect(of(first)).toMatchObject({ realizedGain: 5000, isLongTerm: true });
      expect(of(second)).toMatchObject({ realizedGain: 6000, isLongTerm: false });
    });

    it("a purchase date after the sale is a mistake to correct, not a cost to use", async () => {
      const org = await newOrg();
      await deal(org, await parcel(org, { purchaseDate: at("2024-08-01") }));
      expect((await only(org)).sale).toMatchObject({ realizedGain: null, notKnown: [expect.stringMatching(/after this sale/)] });
    });

    it("a loss is listed and named, and not subtracted from the gains", async () => {
      const org = await newOrg();
      await deal(org, await parcel(org));
      await deal(org, await parcel(org), { acceptedAmount: "25000" });
      expect(await position(org)).toMatchObject({ totalRealizedGains: 60000, potentialLosses: 15000, taxTable: { basis: expect.stringMatching(/Losses are not subtracted/) } });
    });

    it("unrealized gains count held property with both figures, and say how many lack one", async () => {
      const org = await newOrg();
      await parcel(org, { marketValue: "90000" });
      await parcel(org, { marketValue: "90000", purchasePrice: null });
      await parcel(org);
      for (const over of [{ status: "prospect", purchaseDate: null }, { status: "sold" }, { status: "deleted" }, { soldDate: at("2024-01-01") }]) {
        await parcel(org, { marketValue: "700000", ...over });
      }
      expect(await position(org)).toMatchObject({ unrealizedGains: 50000, holdingsNotCounted: 2 });
    });
  });

  describe("what the page suggests", () => {
    it("a 1031 needs the whole net price reinvested, and is listed only while its 180 days run", async () => {
      const org = await newOrg();
      const id = await deal(org, await parcel(org), { closingCosts: "4000" });
      const open = (await position(org)).exchange1031Candidates;
      expect(open).toEqual([expect.objectContaining({ dealId: id, requiredReplacementValue: 96000, deadline45Day: "2024-07-30", deadline180Day: "2024-12-12" })]);
      NOW = new Date("2024-12-12T18:00:00Z");
      expect((await position(org)).exchange1031Candidates).toHaveLength(1);
      NOW = new Date("2024-12-13T18:00:00Z");
      const later = await position(org);
      expect(later.exchange1031Candidates).toEqual([]);
      expect(JSON.stringify(later.recommendations)).not.toMatch(/Opportunity/);
    });

    it("an installment sale is one with a note on the property, not any large gain", async () => {
      const org = await newOrg();
      const p = await parcel(org);
      const carried = await deal(org, p);
      await deal(org, await parcel(org), { acceptedAmount: "900000" });
      await db.insert(s.notes).values({
        organizationId: org.id, propertyId: p, originalPrincipal: "90000", currentBalance: "90000", interestRate: "9", termMonths: 60,
        monthlyPayment: "1868", startDate: at("2024-06-15"), firstPaymentDate: at("2024-07-15"), maturityDate: at("2029-06-15"), atrExemptionCode: "legacy",
      });
      expect((await position(org)).installmentSaleOpportunities.map((i: { dealId: number }) => i.dealId)).toEqual([carried]);
    });

    it("no savings figure, and nothing that can no longer be done to a closed sale", async () => {
      const org = await newOrg();
      for (let i = 0; i < 5; i++) await deal(org, await parcel(org), { acceptedAmount: i ? "400000" : "20000" });
      await deal(org, await parcel(org, { purchaseDate: at("2023-07-20") }));
      const p = await position(org);
      expect(p.recommendations.length).toBeGreaterThanOrEqual(5);
      // Words only (2027-01-01): a record whose id happened to be 1031 read as a 1031 exchange.
      const text = JSON.stringify([p.recommendations, p.transactions], (key, v) => (typeof v === "number" || /id$/i.test(key) ? undefined : v));
      expect(text).toContain("Dealer vs. Investor Status Review");
      expect(text).not.toMatch(/saving|1031|defer entire|Consider holding|eliminate/i);
    });

    it("only sales make a dealer: five closed purchases are not five sales", async () => {
      const org = await newOrg();
      for (let i = 0; i < 5; i++) await deal(org, await parcel(org), { type: "acquisition" });
      const before = await ask(org, "dealer-classification");
      expect(before.body.stats).toMatchObject({ salesLast12Months: 0, salesLast24Months: 0, medianHoldDays: null, shortHoldShare: null });
      expect(before.body).not.toHaveProperty("dealerProbabilityPct");
      await deal(org, await parcel(org));
      expect((await ask(org, "dealer-classification")).body.stats.salesLast12Months).toBe(1);
    });
  });

  describe("the AI report", () => {
    const report = async (org: Org) => {
      ACTING.org = org;
      return request(app).post("/api/tax-optimizer/report").send({ taxYear: 2024 });
    };
    it("is told how many sales are left out, and not to invent an amount", async () => {
      const org = await newOrg();
      await deal(org, await parcel(org));
      await deal(org, await parcel(org, { purchasePrice: null }), { acceptedAmount: "777000" });
      expect((await report(org)).status).toBe(200);
      expect(ACTING.prompt).toMatch(/Closed sales in these figures: 1\n/);
      expect(ACTING.prompt).toMatch(/isn't recorded: 1\n/);
      expect(ACTING.prompt).toMatch(/Use only the dollar amounts above/);
      expect(ACTING.prompt).not.toMatch(/777/);
    });
    it("is refused when no sale's gain is known, before the model is asked", async () => {
      const org = await newOrg();
      await deal(org, await parcel(org, { purchasePrice: null }));
      const res = await report(org);
      expect(res.status).toBe(400);
      expect(res.body.details.reason).toBe("no_sale_counted");
      expect(ACTING.prompt).toBe("");
    });
  });
});
