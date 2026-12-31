/**
 * A flip from purchase to sale, through the real routes and a real database:
 * the project's own page, Pax, Finance's "Project P&L" and "Your results" give
 * the same profit.
 *
 * Before this, purchase closing costs had nowhere to go, so no finished rehab
 * ever showed its profit, and Finance showed $100,000 for a flip that made
 * $17,650. SYNTHETIC data only.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("flipProfit.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));

const tag = `flp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("a flip's profit is one number — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  const orgs: number[] = [];

  async function newOrg() {
    const user = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user } as never).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, displayName: "Dana Owner", role: "owner" });
    orgs.push(org.id);
    return { orgId: org.id as number, user };
  }
  async function soldProperty(orgId: number) {
    const [p] = await db.insert(s.properties).values({
      organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Fulton", state: "GA", sizeAcres: "0.2",
      status: "sold", purchasePrice: "130000", soldPrice: "230000", soldDate: new Date(),
    } as never).returning();
    await db.insert(s.deals).values([
      { organizationId: orgId, propertyId: p.id, type: "acquisition", status: "closed", acceptedAmount: "130000", closingDate: new Date() },
      { organizationId: orgId, propertyId: p.id, type: "disposition", status: "closed", acceptedAmount: "230000", closingDate: new Date() },
    ] as never);
    return p.id as number;
  }
  const as = (user: string) => ({
    get: (url: string) => request(app).get(url).set("x-test-user", user),
    post: (url: string, body: object) => request(app).post(url).set("x-test-user", user).send(body),
    patch: (url: string, body: object) => request(app).patch(url).set("x-test-user", user).send(body),
  });
  /** A rehab with everything the screens ask for, except the purchase's closing costs. */
  async function finishedRehab(user: string, propertyId: number) {
    const me = as(user);
    const id = (await me.post("/api/rehabs", { propertyId, name: "12 Elm", purchasePriceCents: 13_000_000, status: "closed" }).expect(201)).body.rehab.id as string;
    await me.post(`/api/rehabs/${id}/line-items`, { category: "kitchen", scope: "Kitchen", spentCents: 4_000_000 }).expect(201);
    await me.post(`/api/rehabs/${id}/line-items`, { category: "roof", scope: "Roof", spentCents: 2_000_000 }).expect(201);
    await me.post(`/api/rehabs/${id}/holding-entries`, { entryDate: "2026-11-01", category: "interest", amountCents: 375_000 }).expect((r) => { if (r.status >= 300) throw new Error(JSON.stringify(r.body)); });
    await me.post(`/api/rehabs/${id}/realized`, { salePriceCents: 23_000_000, sellingCostsCents: 1_600_000, closingDate: "2026-12-10" }).expect(200);
    return id;
  }
  async function finance(user: string) {
    const projects = (await as(user).get("/api/finance/portfolio-summary").expect(200)).body.projects;
    const outcome = (await as(user).get("/api/finance/outcome").expect(200)).body;
    return { projects, outcome };
  }
  const projectNet = async (user: string, id: string) => (await as(user).get(`/api/rehabs/${id}`).expect(200)).body.realized.grading;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rehabs")).registerRehabRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    (await import("../../server/routes-growth")).registerGrowthRoutes(app);
  });
  afterAll(async () => {
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  it("closing costs saved on the project give the same $17,650 everywhere, and clearing them takes it back", async () => {
    const { orgId, user } = await newOrg();
    const id = await finishedRehab(user, await soldProperty(orgId));

    // Not recorded yet: no profit anywhere, and the missing cost by name.
    expect(await projectNet(user, id)).toMatchObject({ realizedNetCents: null, netMissing: ["purchase closing costs"] });
    let f = await finance(user);
    expect(f.projects.monthSales).toEqual([{ basis: "some_costs", sales: 1, priceCents: 23_000_000, cents: 2_025_000, missing: ["purchase closing costs"] }]);
    expect(f.outcome.realisedProfit.status).toBe("refused");
    expect(f.outcome.beforeCosts).toEqual({ sales: 1, cents: 2_025_000, missing: ["purchase closing costs"] });

    await as(user).patch(`/api/rehabs/${id}`, { purchaseClosingCents: 260_000 }).expect(200);
    expect(await projectNet(user, id)).toMatchObject({ realizedNetCents: 1_765_000, netMissing: [] });
    f = await finance(user);
    expect(f.projects).toMatchObject({ netMtd: 17650, grossMarginPct: 7.7, monthSales: [{ basis: "all_costs", sales: 1 }] });
    expect(f.outcome.realisedProfit).toEqual({ status: "shown", cents: 1_765_000, salesCounted: 1 });
    const { paxGetRehabDetail } = await import("../../server/ai/flipTools");
    expect(JSON.stringify(await paxGetRehabDetail(orgId, id))).toContain('"realizedNetCents":1765000');

    // Blank is "not recorded" again, never $0. $0 is an answer.
    const cleared = await as(user).patch(`/api/rehabs/${id}`, { purchaseClosingCents: null }).expect(200);
    expect(cleared.body.rehab.purchaseClosingCents).toBeNull();
    expect((await finance(user)).projects.monthSales[0].basis).toBe("some_costs");
    await as(user).patch(`/api/rehabs/${id}`, { purchaseClosingCents: 0 }).expect(200);
    expect(await projectNet(user, id)).toMatchObject({ realizedNetCents: 2_025_000, netMissing: [] });
  });

  it("money written down twice comes off once: contractor payments, and closing costs on the purchase and sale", async () => {
    const { orgId, user } = await newOrg();
    const id = await finishedRehab(user, await soldProperty(orgId));
    await as(user).patch(`/api/rehabs/${id}`, { purchaseClosingCents: 260_000 }).expect(200);
    const [roofer] = await db.insert(s.contractors).values({ organizationId: orgId, name: "Roofer" }).returning();
    await db.insert(s.contractorPayments).values({ organizationId: orgId, contractorId: roofer.id, rehabId: id, amountCents: 2_000_000, paidAt: "2026-11-05", taxYear: 2026 });
    await db.update(s.deals).set({ closingCosts: "2600" }).where((await import("drizzle-orm")).eq(s.deals.organizationId, orgId));
    const f = await finance(user);
    expect(f.projects.netMtd).toBe(17650);
    expect(f.outcome.realisedProfit).toMatchObject({ cents: 1_765_000 });
  });

  it("one account's rehab never touches another's figures", async () => {
    const { orgId, user } = await newOrg();
    const { orgId: otherOrg, user: other } = await newOrg();
    const propertyId = await soldProperty(orgId);
    const theirs = await soldProperty(otherOrg);
    await finishedRehab(user, propertyId);
    // A project row that points at another account's property is still only its own account's.
    await db.insert(s.rehabs).values({ organizationId: orgId, propertyId: theirs, name: "Stray", purchaseClosingCents: 5_000_000 });

    const f = await finance(other);
    expect(f.projects).toMatchObject({ netMtd: 100_000, monthSales: [{ basis: "price_only", sales: 1 }] });
    expect(f.outcome).toMatchObject({ realisedProfit: { cents: 10_000_000 }, salesPriceOnly: 1, beforeCosts: null });
  });
});
