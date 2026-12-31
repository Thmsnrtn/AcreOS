/**
 * Closing a sale deal marks its property sold, at the deal's price and on its
 * closing date (founder decision 2026-12-30), through the REAL registered
 * routes and a real database, on every path that closes a deal.
 *
 *  - Blanks are filled; a sold price or date somebody recorded is never replaced.
 *  - No price or date is made up: neither the offer, nor $0, nor today.
 *  - Only a property that was the organization's to sell.
 *  - Undoing the close puts back exactly what the close wrote.
 *  - One sale is reported once.
 *
 * SYNTHETIC data only; every run uses its own tagged organizations.
 */
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const H = vi.hoisted(() => ({ org: null as { id: number } | null, user: { id: "", email: "" } }));

vi.mock("../../server/utils/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/utils/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: H.user }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: H.org, organizationId: H.org?.id }); next(); },
}));
vi.mock("../../server/services/dealLifecycleEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/dealLifecycleEvents")>()),
  recordDealTransitionEvidence: vi.fn(),
}));

useRealDb("saleMarksPropertySold.realdb.test.ts");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const tag = `smp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SOLD_ON = new Date("2026-12-01T00:00:00Z");
const SOLD = { status: "sold", price: 95000, date: SOLD_ON.toISOString() };

describe.runIf(realDbAvailable)("a closed sale marks its property sold (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let org: { id: number };
  let agentOrg: { id: number };

  const send = (method: "post" | "patch" | "put", url: string, body: object = {}) =>
    request(app)[method](url).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    s = await import("@shared/schema");
    const makeOrg = async (slug: string, onboardingData: object = {}) => {
      const [o] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: `${slug}-owner`, timezone: "America/Phoenix", onboardingData } as never).returning();
      await db.insert(s.teamMembers).values({ organizationId: o.id, userId: `${slug}-owner`, role: "owner" } as never);
      return o;
    };
    org = await makeOrg(tag);
    agentOrg = await makeOrg(`${tag}a`, { businessType: "agent_investor" });
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
  });
  beforeEach(() => { H.org = org; H.user = { id: `${tag}-owner`, email: "owner@example.test" }; });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [org?.id, agentOrg?.id]).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  async function property(values: Record<string, unknown> = {}) {
    const [p] = await db.insert(s.properties).values({
      organizationId: org.id, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "owned", ...values,
    } as never).returning();
    return p.id as number;
  }
  /** A sale in escrow at $95,000, its closing date past. */
  async function dealOn(propertyId: number, values: Record<string, unknown> = {}) {
    const [d] = await db.insert(s.deals).values({
      organizationId: org.id, propertyId, type: "disposition", status: "in_escrow", acceptedAmount: "95000", closingDate: SOLD_ON, ...values,
    } as never).returning();
    return d.id as number;
  }
  async function sale(propertyValues: Record<string, unknown> = {}, dealValues: Record<string, unknown> = {}) {
    const propertyId = await property(propertyValues);
    return { propertyId, dealId: await dealOn(propertyId, dealValues) };
  }
  const assign = async (dealId: number, status: string) => (await db.insert(s.contractAssignments).values({
    organizationId: org.id, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status,
  } as never).returning())[0].id as number;
  const doubleClose = (propertyId: number, status: string) => db.insert(s.doubleCloseDeals).values({
    organizationId: org.id, propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status,
  } as never);
  const read = async (id: number) => {
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, id));
    return { status: p.status, price: p.soldPrice === null ? null : Number(p.soldPrice), date: p.soldDate?.toISOString() ?? null };
  };
  const setProperty = (id: number, values: Record<string, unknown>) => db.update(s.properties).set(values as never).where(eq(s.properties.id, id));
  const listingOn = async (propertyId: number) => (await db.insert(s.propertyListings).values({
    organizationId: org.id, propertyId, title: "Lot", askingPrice: "95000", status: "active", syndicationTargets: [{ platform: "craigslist", status: "active" }],
  } as never).returning())[0].id;
  const close = (dealId: number) => send("put", `/api/deals/${dealId}`, { status: "closed" }).expect(200);
  const bulkClose = async (ids: number[]) => {
    const res = await send("post", "/api/deals/bulk-stage-update", { ids, newStage: "closed", confirmed: true });
    expect(res.status, res.text).toBe(200);
  };
  const undo = async (ids: number[]) => {
    const res = await send("post", "/api/deals/bulk-stage-undo", { previousStates: ids.map((id) => ({ id, previousStage: "in_escrow" })) });
    expect(res.status, res.text).toBe(200);
  };

  const closers: Record<string, (id: number) => Promise<unknown>> = {
    "the deal's own form": (id) => close(id),
    "the card dragged to Closed": (id) => send("patch", `/api/deals/${id}/stage`, { stage: "closed" }).expect(200),
    "advancing the stage": (id) => send("post", `/api/deals/${id}/advance-stage`).expect(200),
    "a bulk move": (id) => bulkClose([id]),
    Pax: async (id) => (await import("../../server/ai/tools")).executeTool("update_deal", { deal_id: id, status: "closed" }, org as never, { userId: H.user.id } as never),
    "a workflow": async (id) => {
      const { workflowEngine } = await import("../../server/services/workflow-engine");
      const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
      return engine.executeUpdateRecord(
        { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "closed" } } },
        { organizationId: org.id, triggerEvent: "deal.updated", triggerData: { entityType: "deal", entityId: id }, variables: {} },
      );
    },
    "the agent engine": async (id) => (await import("../../server/services/executionEngine")).executionEngine
      .getActionExecutor("advance_deal_stage")!({ orgId: org.id, agentCodename: "test", action: "advance_deal_stage", input: { dealId: id, newStage: "closed" } }),
    // The title company's closing and a call transcript write through this.
    "the shared deal write": (id) => storage.updateDeal(id, { status: "closed" }, undefined, org.id),
  };
  it.each(Object.keys(closers))("closed by %s: sold, at the agreed price, on the closing date", async (who) => {
    const d = await sale();
    await closers[who](d.dealId);
    expect(await read(d.propertyId)).toEqual(SOLD);
  });

  it("the listing comes down the way it does for a sale marked by hand", async () => {
    const byDeal = await sale({ status: "listed" });
    const byHand = await property({ status: "listed" });
    const [a, b] = [await listingOn(byDeal.propertyId), await listingOn(byHand)];
    await close(byDeal.dealId);
    await send("put", `/api/properties/${byHand}`, { status: "sold" }).expect(200);
    const listing = async (id: number) => {
      const [l] = await db.select().from(s.propertyListings).where(eq(s.propertyListings.id, id));
      return { status: l.status, targets: l.syndicationTargets?.map((t) => t.status) };
    };
    expect(await listing(a)).toEqual({ status: "sold", targets: ["manual_action_required"] });
    expect(await listing(b)).toEqual(await listing(a));
  });

  describe("nothing is made up and nothing recorded is replaced", () => {
    it.each([
      ["no agreed price, only an offer", { acceptedAmount: null, offerAmount: "88000" }, { price: null }],
      ["an agreed price of $0", { acceptedAmount: "0" }, { price: null }],
      ["no closing date", { closingDate: null }, { date: null }],
      ["a closing date still ahead", { closingDate: new Date("2099-01-01T00:00:00Z") }, { date: null }],
    ])("%s: still sold, and that field stays blank", async (_n, dealValues, expected) => {
      const d = await sale({}, dealValues);
      await close(d.dealId);
      expect(await read(d.propertyId)).toEqual({ ...SOLD, ...expected });
    });

    it("a closing date before the property was bought is not stored", async () => {
      const d = await sale({ purchaseDate: new Date("2026-12-10T00:00:00Z") });
      await close(d.dealId);
      expect(await read(d.propertyId)).toEqual({ ...SOLD, date: null });
    });

    it("a sold price or date recorded by a person stays, and only the blank one is filled", async () => {
      const priced = await sale({ status: "sold", soldPrice: "91000" });
      const dated = await sale({ status: "sold", soldDate: new Date("2026-11-20T00:00:00Z") });
      await close(priced.dealId);
      await close(dated.dealId);
      expect(await read(priced.propertyId)).toEqual({ ...SOLD, price: 91000 });
      expect(await read(dated.propertyId)).toEqual({ ...SOLD, date: "2026-11-20T00:00:00.000Z" });
    });

    it("a price and date given or corrected after the close follow the deal, until somebody edits the property", async () => {
      const d = await sale({}, { acceptedAmount: null, closingDate: null });
      await close(d.dealId);
      const put = (body: object) => send("put", `/api/deals/${d.dealId}`, body).expect(200);
      await put({ acceptedAmount: "95000", closingDate: "2026-12-01" });
      expect(await read(d.propertyId)).toEqual(SOLD);
      await put({ closingDate: "2026-12-03", acceptedAmount: "96000" });
      expect(await read(d.propertyId)).toEqual({ status: "sold", price: 96000, date: "2026-12-03T00:00:00.000Z" });
      await setProperty(d.propertyId, { soldPrice: "97500" });
      await put({ acceptedAmount: "98000" });
      expect((await read(d.propertyId)).price).toBe(97500);
      // The sold mark taken off by hand is not put back by an edit to the deal.
      await setProperty(d.propertyId, { status: "owned" });
      await put({ acceptedAmount: "99000" });
      expect((await read(d.propertyId)).status).toBe("owned");
    });
  });

  describe("only a property that was theirs to sell", () => {
    const untouched = async (propertyId: number, status: string) =>
      expect(await read(propertyId)).toEqual({ status, price: null, date: null });

    it("a purchase never marks its property sold", async () => {
      const d = await sale({ status: "under_contract" }, { type: "acquisition" });
      await close(d.dealId);
      await untouched(d.propertyId, "owned");
    });

    it("a contract assigned to a buyer, written on the sale or on the purchase beside it", async () => {
      const onSale = await sale({ status: "under_contract" });
      await assign(onSale.dealId, "signed");
      await close(onSale.dealId);
      await untouched(onSale.propertyId, "under_contract");

      const beside = await sale({ status: "listed" });
      const purchase = await dealOn(beside.propertyId, { type: "acquisition", acceptedAmount: "80000" });
      await assign(purchase, "signed");
      await close(beside.dealId);
      await untouched(beside.propertyId, "listed");
      await close(purchase);
      await untouched(beside.propertyId, "prospect");

      // The other order: the assigned purchase had closed before the sale did.
      const after = await sale({ status: "under_contract" });
      const assignedFirst = await dealOn(after.propertyId, { type: "acquisition", status: "closed" });
      await assign(assignedFirst, "signed");
      await close(after.dealId);
      await untouched(after.propertyId, "under_contract");
    });

    it("signed only after the sale closed: the sold mark, price and date come off again", async () => {
      const d = await sale({ status: "under_contract" });
      const a = await assign(d.dealId, "sent_for_signature");
      await close(d.dealId);
      expect(await read(d.propertyId)).toEqual(SOLD);
      await send("patch", `/api/deals/${d.dealId}/assignments/${a}`, { status: "signed" }).expect(200);
      await untouched(d.propertyId, "under_contract");
    });

    it("a double close whose purchase side has not closed, and one whose has", async () => {
      const planned = await sale({ status: "under_contract" });
      await doubleClose(planned.propertyId, "bc_side_under_contract");
      await close(planned.dealId);
      await untouched(planned.propertyId, "under_contract");

      const bought = await sale({ status: "under_contract" });
      await doubleClose(bought.propertyId, "a_side_closed");
      await close(bought.dealId);
      expect(await read(bought.propertyId)).toEqual(SOLD);
    });

    it("a purchase still open: not theirs yet. Bought and sold in one bulk move: sold", async () => {
      const early = await sale({ status: "under_contract" });
      await dealOn(early.propertyId, { type: "acquisition", acceptedAmount: "80000" });
      await close(early.dealId);
      await untouched(early.propertyId, "under_contract");

      const both = await sale({ status: "under_contract" });
      const purchase = await dealOn(both.propertyId, { type: "acquisition", acceptedAmount: "80000", closingDate: SOLD_ON });
      await bulkClose([both.dealId, purchase]);
      expect(await read(both.propertyId)).toEqual(SOLD);
    });

    it("a purchase that fell through does not stop it, nor does a property nobody moved past prospect", async () => {
      const d = await sale({ status: "prospect" });
      await dealOn(d.propertyId, { type: "acquisition", status: "cancelled" });
      await close(d.dealId);
      expect(await read(d.propertyId)).toEqual(SOLD);
    });

    it("an agent's client deal is the client's sale; the agent's own is the agent's", async () => {
      const inOrg = { organizationId: agentOrg.id };
      const client = await sale({ ...inOrg, status: "listed" }, inOrg);
      const own = await sale({ ...inOrg, status: "listed" }, { ...inOrg, dealBook: "own_investment" });
      for (const d of [client, own]) await storage.updateDeal(d.dealId, { status: "closed" }, undefined, agentOrg.id);
      await untouched(client.propertyId, "listed");
      expect(await read(own.propertyId)).toEqual(SOLD);

      const named = await sale({ status: "listed" }, { dealBook: "client" });
      await close(named.dealId);
      await untouched(named.propertyId, "listed");
    });

    it("a lot is sold alone; a parent with live lots is not sold by a deal on it; a deleted property stays deleted", async () => {
      const parent = await property();
      const lot = await sale({ parentParcelId: parent });
      const onParent = await dealOn(parent);
      const other = await property({ parentParcelId: parent });
      await close(lot.dealId);
      expect(await read(lot.propertyId)).toEqual(SOLD);
      await untouched(parent, "owned");
      await untouched(other, "owned");
      await close(onParent);
      await untouched(parent, "owned");

      const gone = await sale({ status: "deleted" });
      await close(gone.dealId);
      await untouched(gone.propertyId, "deleted");
    });
  });

  describe("undoing a bulk close", () => {
    it.each(["owned", "listed", "under_contract"])("a property that was %s goes back to it, with price and date blank", async (status) => {
      const d = await sale({ status, purchasePrice: "40000", purchaseDate: new Date("2026-01-05T00:00:00Z") });
      // Bought through a closed deal of its own: that does not make the sale true.
      await dealOn(d.propertyId, { type: "acquisition", status: "closed" });
      await bulkClose([d.dealId]);
      expect(await read(d.propertyId)).toEqual(SOLD);
      await undo([d.dealId]);
      expect(await read(d.propertyId)).toEqual({ status, price: null, date: null });
      const [p] = await db.select().from(s.properties).where(eq(s.properties.id, d.propertyId));
      expect([Number(p.purchasePrice), p.purchaseDate?.toISOString()]).toEqual([40000, "2026-01-05T00:00:00.000Z"]);
    });

    it("what a person recorded, before the close or since, is kept", async () => {
      const before = await sale({ status: "sold", soldPrice: "95000" });
      const since = await sale();
      await bulkClose([before.dealId, since.dealId]);
      await setProperty(since.propertyId, { soldPrice: "93000" });
      await undo([before.dealId, since.dealId]);
      expect(await read(before.propertyId)).toEqual({ status: "sold", price: 95000, date: null });
      expect(await read(since.propertyId)).toEqual({ status: "owned", price: 93000, date: null });
    });

    it("another closed sale of the same property keeps it sold", async () => {
      const d = await sale();
      const second = await dealOn(d.propertyId);
      await bulkClose([d.dealId]);
      await close(second);
      await undo([d.dealId]);
      expect(await read(d.propertyId)).toEqual(SOLD);
    });

    it("the change is on the property's record, tied to its deal", async () => {
      const d = await sale();
      await bulkClose([d.dealId]);
      await undo([d.dealId]);
      const rows = await db.select().from(s.auditLog)
        .where(and(eq(s.auditLog.organizationId, org.id), eq(s.auditLog.entityType, "property"), eq(s.auditLog.entityId, d.propertyId)))
        .orderBy(asc(s.auditLog.id));
      expect(rows.map((r) => [r.metadata, r.changes?.before?.status, r.changes?.after?.status])).toEqual([
        [{ settledByDeal: d.dealId, event: "closed" }, "owned", "sold"],
        [{ settledByDeal: d.dealId, event: "undone" }, "sold", "owned"],
      ]);
    });
  });

  it("a past sale added from a file marks its property sold; one before the property was bought again does not", async () => {
    const [sold, again, open] = [await property(), await property({ purchaseDate: new Date("2026-12-15T00:00:00Z") }), await property()];
    const { importDeals } = await import("../../server/services/importExport");
    const row = (propertyId: number, status: string) => ({ propertyId: String(propertyId), type: "disposition", status, acceptedAmount: "95000", closingDate: "2026-12-01" });
    const result = await importDeals([row(sold, "closed"), row(again, "closed"), row(open, "in_escrow")], org.id);
    expect(result.successCount, JSON.stringify(result.errors)).toBe(3);
    expect(await read(sold)).toEqual(SOLD);
    expect(await read(again)).toEqual({ status: "owned", price: null, date: null });
    expect(await read(open)).toEqual({ status: "owned", price: null, date: null });
  });

  it("the tax reports count the sale once, and a sold property is no longer an unrealized gain", async () => {
    // The tax tables on file cover 2024.
    const [o] = await db.insert(s.organizations).values({ name: `${tag}t`, slug: `${tag}t`, ownerId: `${tag}t` } as never).returning();
    try {
      const inOrg = { organizationId: o.id };
      const d = await sale({ ...inOrg, status: "under_contract", marketValue: "120000" }, { ...inOrg, closingDate: null });
      const purchase = await dealOn(d.propertyId, { ...inOrg, type: "acquisition", acceptedAmount: "60000", closingDate: new Date("2024-02-01T00:00:00Z") });
      await storage.updateDeal(purchase, { status: "closed" }, undefined, o.id);
      const { taxOptimizerService } = await import("../../server/services/taxOptimizer");
      const unrealized = async () => (await taxOptimizerService.analyzeYearEndPosition(o.id, 2024)).unrealizedGains;
      expect(await unrealized()).toBe(60000);
      // Sold with its date not known yet.
      await storage.updateDeal(d.dealId, { status: "closed" }, undefined, o.id);
      expect(await read(d.propertyId)).toEqual({ ...SOLD, date: null });
      expect(await unrealized()).toBe(0);

      await storage.updateDeal(d.dealId, { closingDate: new Date("2024-11-01T00:00:00Z") }, undefined, o.id);
      const { generateTaxReport } = await import("../../server/services/financialOSService");
      const report = await generateTaxReport(o.id, 2024);
      expect(report.transactions.map((t) => [t.dealId, t.gainOrLoss])).toEqual([[d.dealId, 35000]]);
      expect([report.totalTaxableGain, report.unreportableTransactions]).toEqual([35000, []]);
    } finally {
      await deleteOrgRows(db, [o.id]).catch(() => undefined);
    }
  });
});
